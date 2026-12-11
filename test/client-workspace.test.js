import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// Client 是 DSH 的 factory bundle，用同一个入口载入，测试不另装 React 或 DSH。
let client;
vm.runInNewContext(readFileSync(new URL("../lib/client.js", import.meta.url), "utf8"), {
  window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => ({})); } } }
});
const { selectWorkspaceId } = client.__test__;
const workspaces = {
  items: [
    { workspaceId: "first", sessionIds: ["one"], createdAt: "2026-01-01" },
    { workspaceId: "actual", sessionIds: ["two"], createdAt: "2026-01-02" }
  ]
};
function sessions(main, recent = "one") {
  return { byId: Object.fromEntries(["one", "two"].map(id => [id, {
    id, retainedBy: id === main ? { mainView: 1 } : { sideView: 1 }, updatedAt: id === recent ? 200 : 100
  }])) };
}

test("workspace: 新快照按 mainView 选择当前工作区，不被最近活动的其他会话覆盖", () => {
  assert.equal(selectWorkspaceId(workspaces, sessions("two")), "actual");
  assert.equal(selectWorkspaceId(workspaces, sessions("one", "two")), "first");
});

test("workspace: 切换主会话后跟随新的工作区，后台持有不算主会话", () => {
  const state = sessions("one");
  assert.equal(selectWorkspaceId(workspaces, state), "first");
  state.byId.one.retainedBy = { sideView: 1 };
  state.byId.two.retainedBy = { mainView: 1 };
  assert.equal(selectWorkspaceId(workspaces, state), "actual");
});

test("workspace: 无主会话时按会话活动时间回退，空工作区按创建时间回退", () => {
  assert.equal(selectWorkspaceId(workspaces, sessions(null, "two")), "actual");
  assert.equal(selectWorkspaceId(workspaces, { byId: {} }), "actual");
  assert.equal(selectWorkspaceId({ items: [] }, { byId: {} }), null);
});

test("workspace: 主会话未归属工作区时不误选另一个项目", () => {
  const state = sessions(null);
  state.byId.ungrouped = { id: "ungrouped", retainedBy: { mainView: 1 }, updatedAt: 300 };
  assert.equal(selectWorkspaceId(workspaces, state), null);
});

test("workspace: 活动时间相同时保持工作区列表顺序", () => {
  const state = sessions(null);
  state.byId.two.updatedAt = state.byId.one.updatedAt;
  assert.equal(selectWorkspaceId(workspaces, state), "first");
});

test("workspace: 子代理和侧聊追溯普通祖先工作区", () => {
  const state = sessions(null);
  state.byId.side = { id: "side", origin: "side", parentId: "two", retainedBy: {} };
  state.byId.child = { id: "child", origin: "subagent", parentId: "side", retainedBy: { mainView: 1 } };
  assert.equal(selectWorkspaceId(workspaces, state), "actual");
});

test("workspace: 父级断链或循环时停止，不回退到无关工作区", () => {
  const state = sessions(null);
  state.byId.child = { id: "child", origin: "subagent", parentId: "missing", retainedBy: { mainView: 1 } };
  assert.equal(selectWorkspaceId(workspaces, state), null);
  state.byId.child.parentId = "side";
  state.byId.side = { id: "side", origin: "side", parentId: "child", retainedBy: {} };
  assert.equal(selectWorkspaceId(workspaces, state), null);
});

test("workspace: 面板订阅新版快照，保留手动选择，切换主会话后恢复联动", () => {
  const hooks = [];
  let cursor = 0;
  let effects = [];
  const changed = (previous, next) => !previous || next.some((value, index) => !Object.is(value, previous[index]));
  const react = {
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState(initial) {
      const index = cursor++;
      if (!hooks[index]) hooks[index] = { value: typeof initial === "function" ? initial() : initial };
      return [hooks[index].value, next => {
        hooks[index].value = typeof next === "function" ? next(hooks[index].value) : next;
      }];
    },
    useMemo(fn, deps) {
      const index = cursor++;
      if (changed(hooks[index]?.deps, deps)) hooks[index] = { value: fn(), deps };
      return hooks[index].value;
    },
    useCallback(fn, deps) { return this.useMemo(() => fn, deps); },
    useEffect(fn, deps) {
      const index = cursor++;
      if (changed(hooks[index]?.deps, deps)) {
        hooks[index] = { deps };
        effects.push(fn);
      }
    }
  };
  let bundle;
  const jsx = (type, props) => ({ type, props });
  vm.runInNewContext(readFileSync(new URL("../lib/client.js", import.meta.url), "utf8"), {
    window: { __ModuleLoader__: { load: ({ factory }) => {
      bundle = factory(name => name === "react" ? react : { jsx, jsxs: jsx });
    } } }
  });
  let state = sessions("one");
  const props = {
    t: key => key, onClose() {}, open: false,
    workspacesList: { getSnapshot() { return workspaces; }, subscribe() {} },
    sessionsList: { getSnapshot() { return state; }, subscribe() {} }
  };
  function render() {
    cursor = 0;
    effects = [];
    const tree = bundle.__test__.GitPanelBody(props);
    effects.forEach(fn => fn());
    return tree.props.children[1].props.children[0].props.children[1].props;
  }
  render();
  assert.equal(render().value, "first");
  render().onChange("actual");
  // 背景会话活动引发列表通知，但联动目标没有改变，不应覆盖用户下拉选择。
  state = sessions("one", "two");
  assert.equal(render().value, "actual");
  state = sessions("two");
  render();
  assert.equal(render().value, "actual");
  state = sessions("one");
  render();
  assert.equal(render().value, "first");
});
