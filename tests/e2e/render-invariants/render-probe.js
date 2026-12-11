// Portions adapted from get-bb/bb (tests/render-invariants/src/render-probe.js @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
//
// Zero-dependency browser init script. Install it with `context.addInitScript` BEFORE the
// page's React bundle runs: it registers (or safely wraps an existing) __REACT_DEVTOOLS_GLOBAL_HOOK__ that
// records every fiber that performed work in each commit, then exposes
// window.__renderProbe.{reset, report, settle, activeNonCompositedAnimations}.
(() => {
  const PERFORMED_WORK = 1;
  const HOST_COMPONENT = 5;
  const HOST_TEXT = 6;
  // FunctionComponent, ClassComponent, ForwardRef, MemoComponent, SimpleMemoComponent
  const COMPONENT_TAGS = new Set([0, 1, 11, 14, 15]);
  const COMPOSITED_PROPERTIES = new Set(["transform", "opacity"]);
  const TIMING_KEYS = new Set(["offset", "computedOffset", "easing", "composite"]);

  const state = { commits: 0, commitsSinceLoad: 0, lastCommitAt: 0, renders: [], errors: [] };

  function componentName(fiber) {
    const type = fiber.type;
    if (type === null || type === undefined) return "Anonymous";
    if (fiber.tag === 11) {
      const render = type.render;
      return type.displayName || (render && (render.displayName || render.name)) || "ForwardRef";
    }
    if (fiber.tag === 14) {
      const inner = type.type;
      return type.displayName || (inner && (inner.displayName || inner.name)) || "Memo";
    }
    return type.displayName || type.name || "Anonymous";
  }

  // The host nodes a component renders at its own top level; falls back to the nearest
  // host ancestor for components that render nothing.
  function topLevelHostNodes(fiber) {
    const nodes = [];
    const stack = [fiber.child];
    while (stack.length > 0) {
      const next = stack.pop();
      if (next === null || next === undefined) continue;
      stack.push(next.sibling);
      if (next.tag === HOST_COMPONENT) {
        nodes.push(next.stateNode);
      } else if (next.tag === HOST_TEXT) {
        if (next.stateNode.parentElement !== null) nodes.push(next.stateNode.parentElement);
      } else {
        stack.push(next.child);
      }
    }
    if (nodes.length > 0) return nodes;
    for (let parent = fiber.return; parent !== null; parent = parent.return) {
      if (parent.tag === HOST_COMPONENT) return [parent.stateNode];
    }
    return [];
  }

  function describe(fiber, mounted) {
    return { name: componentName(fiber), mounted, nodes: topLevelHostNodes(fiber) };
  }

  function collect(root) {
    const stack = [root];
    while (stack.length > 0) {
      const fiber = stack.pop();
      const previous = fiber.alternate;
      if (COMPONENT_TAGS.has(fiber.tag)) {
        const mounted = previous === null;
        if (mounted || (fiber.flags & PERFORMED_WORK) === PERFORMED_WORK) {
          state.renders.push(describe(fiber, mounted));
        }
      }
      // A bailed-out subtree shares its child pointer with the previous tree: skip it.
      if (previous !== null && fiber.child === previous.child) continue;
      for (let child = fiber.child; child !== null; child = child.sibling) stack.push(child);
    }
  }

  function recordCommit(root) {
    try {
      state.commits += 1;
      state.commitsSinceLoad += 1;
      state.lastCommitAt = performance.now();
      collect(root.current);
    } catch (error) {
      state.errors.push(String(error));
    }
  }

  // Install a fresh hook only when none exists. An existing hook (React DevTools, another
  // init script) keeps its object identity, `renderers` Map and handlers: `inject` and
  // `onCommitFiberRoot` are wrapped so the original runs too and its return value wins.
  const PROBE_WRAPPED = Symbol.for("paperwork.renderProbe.wrapped");
  const NOOP_METHODS = ["checkDCE", "onScheduleFiberRoot", "onCommitFiberUnmount", "onPostCommitFiberRoot", "setStrictMode"];
  function installHook() {
    let hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    if (hook === null || hook === undefined || typeof hook !== "object") {
      hook = { renderers: new Map(), supportsFiber: true };
      window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
    }
    if (hook[PROBE_WRAPPED] === true) return;
    try {
      const originalInject = hook.inject;
      const originalCommit = hook.onCommitFiberRoot;
      if (!(hook.renderers instanceof Map)) hook.renderers = new Map();
      if (hook.supportsFiber === undefined) hook.supportsFiber = true;
      hook.inject = function (...args) {
        if (typeof originalInject === "function") return originalInject.apply(this, args);
        const id = this.renderers.size + 1;
        this.renderers.set(id, args[0]);
        return id;
      };
      hook.onCommitFiberRoot = function (...args) {
        recordCommit(args[1]);
        return typeof originalCommit === "function" ? originalCommit.apply(this, args) : undefined;
      };
      for (const name of NOOP_METHODS) if (typeof hook[name] !== "function") hook[name] = () => {};
      Object.defineProperty(hook, PROBE_WRAPPED, { value: true });
    } catch (error) {
      state.errors.push(`hook wrap failed: ${String(error)}`);
    }
  }
  installHook();

  function locate(render) {
    const node = render.nodes[0];
    if (node === undefined) return "no DOM";
    const tag = node.tagName.toLowerCase();
    const label = node.getAttribute("aria-label");
    if (label !== null) return `<${tag} aria-label="${label}">`;
    const className = typeof node.className === "string" ? node.className : "";
    return `<${tag} class="${className.slice(0, 48)}">`;
  }

  // Infinite, running CSS/Web animations that the compositor cannot run on its own
  // (animating anything besides transform/opacity, or targeting a non-HTML element).
  function activeNonCompositedAnimations() {
    return document.getAnimations().flatMap((animation) => {
      const effect = animation.effect;
      if (
        animation.playState !== "running" ||
        !(effect instanceof KeyframeEffect) ||
        effect.getTiming().iterations !== Infinity
      ) {
        return [];
      }
      const properties = [
        ...new Set(
          effect
            .getKeyframes()
            .flatMap((frame) => Object.keys(frame).filter((key) => !TIMING_KEYS.has(key))),
        ),
      ];
      const target = effect.target;
      const composited =
        target instanceof HTMLElement &&
        properties.every((property) => COMPOSITED_PROPERTIES.has(property));
      if (composited) return [];
      return [
        {
          name: animation instanceof CSSAnimation ? animation.animationName : animation.id,
          target: target === null ? "none" : target.tagName.toLowerCase(),
          properties,
        },
      ];
    });
  }

  window.__renderProbe = {
    reset() {
      state.commits = 0;
      state.renders = [];
    },
    quietFor() {
      return performance.now() - state.lastCommitAt;
    },
    renderCount() {
      return state.renders.length;
    },
    // Resolves once no React commit happened for `quietMs` (default 500 ms) or rejects
    // after `timeoutMs` (default 10 s) with the renders that kept the page busy.
    settle(quietMs = 500, timeoutMs = 10_000) {
      const startedAt = performance.now();
      return new Promise((resolve, reject) => {
        const poll = () => {
          if (this.quietFor() >= quietMs) return resolve(state.commits);
          if (performance.now() - startedAt > timeoutMs) {
            return reject(new Error(`page never stayed commit-free for ${quietMs} ms`));
          }
          setTimeout(poll, 50);
        };
        poll();
      });
    },
    activeNonCompositedAnimations,
    report(containerSelector, since = 0) {
      const container =
        containerSelector === null || containerSelector === undefined
          ? null
          : document.querySelector(containerSelector);
      if (containerSelector && container === null) {
        throw new Error(`No element matches ${containerSelector}`);
      }
      return {
        commits: state.commits,
        commitsSinceLoad: state.commitsSinceLoad,
        lastCommitAt: state.lastCommitAt,
        errors: state.errors,
        renders: state.renders.slice(since).map((render) => ({
          name: render.name,
          mounted: render.mounted,
          location: locate(render),
          insideContainer:
            container !== null &&
            render.nodes.length > 0 &&
            render.nodes.every((node) => container.contains(node)),
        })),
      };
    },
  };
})();
