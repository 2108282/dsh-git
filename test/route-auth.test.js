import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import test from "node:test";
import { apply } from "../lib/index.js";

const PREFIX = "/api/dsdesktop/git";
const METHODS = {
  "/repos": "GET",
  "/status": "GET",
  "/log": "GET",
  "/commit-detail": "GET",
  "/branches": "GET",
  "/checkout": "POST",
  "/stage": "POST",
  "/unstage": "POST",
  "/commit": "POST",
  "/push": "POST",
  "/undo-commit": "POST"
};
const OWNER = { principal: { kind: "owner" } };

function request(path, method, headers = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify({ workspaceId: "missing-workspace" }))]);
  req.method = method;
  req.url = `${path}?workspaceId=missing-workspace`;
  req.headers = { "content-type": "application/json", ...headers };
  return req;
}

function response() {
  return {
    statusCode: null,
    headers: null,
    body: null,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(raw) { this.body = JSON.parse(raw); }
  };
}

test("registered Git routes enforce owner access before repository operations", async (t) => {
  let gitCalls = 0;
  const gitMock = t.mock.method(childProcess, "execFile", () => {
    gitCalls++;
    throw new Error("Git must not run in route authorization tests");
  });
  syncBuiltinESMExports();
  t.after(() => {
    gitMock.mock.restore();
    syncBuiltinESMExports();
  });

  const routes = [];
  let workspaceQueries = 0;
  const ctx = {
    effect: (install) => install(),
    webServer: {
      port: 3080,
      register: (route) => { routes.push(route); return () => {}; }
    },
    workspaceRegistry: {
      get: (workspaceId) => {
        workspaceQueries++;
        assert.equal(workspaceId, "missing-workspace");
        return undefined;
      }
    }
  };
  apply(ctx);
  assert.deepEqual(routes.map((route) => route.path).sort(), Object.keys(METHODS).map((suffix) => PREFIX + suffix).sort());

  for (const route of routes) {
    const method = METHODS[route.path.slice(PREFIX.length)];
    assert.equal(route.kind, "exact");
    assert.equal(route.auth, "required");

    await t.test(`${route.path}: missing and non-owner peers receive 403`, async () => {
      for (const peer of [undefined, null, {}, { principal: null }, { principal: {} }, { principal: { kind: "guest" } }]) {
        const queriesBefore = workspaceQueries;
        const res = response();
        await route.handler(request(route.path, method), res, peer);
        assert.equal(res.statusCode, 403);
        assert.equal(res.headers["content-type"], "application/json; charset=utf-8");
        assert.deepEqual(res.body, { ok: false, error: { code: "forbidden", message: "仅允许 owner 访问 Git 面板" } });
        assert.equal(workspaceQueries, queriesBefore);
        assert.equal(gitCalls, 0);
      }
    });

    await t.test(`${route.path}: owner reaches the read/write business handler`, async () => {
      const queriesBefore = workspaceQueries;
      const res = response();
      await route.handler(request(route.path, method, { origin: "http://127.0.0.1:3080" }), res, OWNER);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, "workspace-not-found");
      assert.equal(workspaceQueries, queriesBefore + 1);
      assert.equal(gitCalls, 0);
    });

    await t.test(`${route.path}: owner still requires an allowed origin`, async () => {
      const queriesBefore = workspaceQueries;
      const res = response();
      await route.handler(request(route.path, method, { origin: "http://example.com:3080" }), res, OWNER);
      assert.equal(res.statusCode, 403);
      assert.equal(res.body.error.code, "forbidden-origin");
      assert.equal(workspaceQueries, queriesBefore);
      assert.equal(gitCalls, 0);
    });

    if (method === "POST") {
      await t.test(`${route.path}: owner still requires JSON writes`, async () => {
        const queriesBefore = workspaceQueries;
        const res = response();
        await route.handler(request(route.path, method, { "content-type": "text/plain" }), res, OWNER);
        assert.equal(res.statusCode, 415);
        assert.equal(res.body.error.code, "unsupported-media-type");
        assert.equal(workspaceQueries, queriesBefore);
        assert.equal(gitCalls, 0);
      });
    }
  }
});
