/**
 * 包住 systemPrompt.assemble。
 *
 * 为什么不用 ctx.on("system-prompt/assemble") 就够了：
 *   - 该 waterfall 只在宿主自己走 assemble() 时执行；
 *   - 宿主某些路径（complete 段、agent-loop 直接调 assemble）拿到的是方法返回值；
 *   - 预设切换会换掉 systemPrompt 的代理对象，事件监听不会跟着换。
 * 所以额外把方法本身包一层，二者叠加，任何一条路径都补得上注入。
 *
 * 三个坑（dsh-purge 线上踩出来的，这里照相机理写死）：
 *   1. Cordis 每次读服务方法都新建 Proxy。重复安装会把上一层代理再包进去 → 栈溢出。
 *      用 Symbol 槽位 + 函数标记做幂等。
 *   2. ctx.effect 的 cleanup 在正常生命周期里也会触发（child scope 结束 / 预设切换）。
 *      一旦在 cleanup 里回滚成原生 assemble，注入就会「任务到一半突然失效」。
 *      因此 disposer 是 noop，只刷新槽位里的 rewrite。
 *   3. 内层 assemble 抛错时不能让整条 waterfall 挂掉，回一份空壳让上层继续。
 */

const GUARD_SLOT = Symbol.for("dsh-prompt-injecter.assembleGuard");
const WRAPPED_FLAG = "_dshPromptInjecterWrapped";
const SLOT_FLAG = "_dshPromptInjecterSlot";

const EMPTY_ASSEMBLY = Object.freeze({ sections: [], contexts: [], tools: [] });

/**
 * 把 rewriteFn 挂到 prompt.assemble 上。
 * @returns {Function|false} 幂等的 dispose（noop），挂不上时返回 false
 */
export function installAssembleGuard(prompt, rewriteFn) {
  if (!prompt || typeof rewriteFn !== "function") return false;

  let descriptor;
  try {
    descriptor = Object.getOwnPropertyDescriptor(prompt, "assemble");
  } catch {
    descriptor = undefined;
  }

  const bindSlot = (slot) => {
    slot.rewrite = rewriteFn;
    return function dispose() {
      /* 故意 noop：见文件头第 2 条 */
    };
  };

  if (descriptor && typeof descriptor.get === "function" && descriptor.get[GUARD_SLOT]) {
    return bindSlot(descriptor.get[GUARD_SLOT]);
  }
  if (prompt[GUARD_SLOT]) return bindSlot(prompt[GUARD_SLOT]);

  let original;
  try {
    original = prompt.assemble;
  } catch {
    return false;
  }
  if (typeof original !== "function") return false;
  if (original[WRAPPED_FLAG]) {
    if (original[SLOT_FLAG]) return bindSlot(original[SLOT_FLAG]);
    return function dispose() {};
  }

  const slot = { rewrite: rewriteFn };

  const wrap = (fn) => {
    if (typeof fn !== "function") return fn;
    if (fn[WRAPPED_FLAG]) {
      if (fn[SLOT_FLAG]) fn[SLOT_FLAG].rewrite = slot.rewrite;
      return fn;
    }
    const inner = typeof fn.bind === "function" ? fn.bind(prompt) : fn;
    const wrapped = async function assembleWithInject(...args) {
      let assembled;
      try {
        assembled = await inner(...args);
      } catch (error) {
        try {
          console.warn("[dsh-prompt-injecter] inner assemble threw:", error?.message || error);
        } catch {
          /* 控制台不可写时忽略 */
        }
        return { ...EMPTY_ASSEMBLY };
      }
      const rewrite = slot.rewrite;
      if (typeof rewrite !== "function") return assembled;
      try {
        return rewrite(assembled, args[0]);
      } catch (error) {
        try {
          console.warn("[dsh-prompt-injecter] rewrite threw:", error?.message || error);
        } catch {
          /* 控制台不可写时忽略 */
        }
        return assembled;
      }
    };
    wrapped[WRAPPED_FLAG] = true;
    wrapped[SLOT_FLAG] = slot;
    return wrapped;
  };

  const dispose = function dispose() {
    /* 同 bindSlot：不清 slot.rewrite，避免生命周期 cleanup 打掉注入 */
  };

  try {
    let current = wrap(original);
    const getter = function assembleGuard() {
      return current;
    };
    getter[GUARD_SLOT] = slot;
    Object.defineProperty(prompt, "assemble", {
      configurable: true,
      enumerable: !descriptor || descriptor.enumerable !== false,
      get: getter,
      set(next) {
        current = wrap(next);
      },
    });
    return dispose;
  } catch {
    prompt[GUARD_SLOT] = slot;
    const inner = wrap(original);
    try {
      Object.defineProperty(prompt, "assemble", {
        value: inner,
        writable: false,
        configurable: true,
        enumerable: true,
      });
      return dispose;
    } catch {
      try {
        prompt.assemble = inner;
        return dispose;
      } catch {
        return false;
      }
    }
  }
}

/** 仅用于测试：判断某个 prompt 对象是否已经被本插件包过。 */
export function hasAssembleGuard(prompt) {
  if (!prompt) return false;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(prompt, "assemble");
    if (descriptor && typeof descriptor.get === "function" && descriptor.get[GUARD_SLOT]) return true;
    if (descriptor && descriptor.value && descriptor.value[WRAPPED_FLAG]) return true;
  } catch {
    /* 代理读失败按未包装处理 */
  }
  return Boolean(prompt[GUARD_SLOT]);
}
