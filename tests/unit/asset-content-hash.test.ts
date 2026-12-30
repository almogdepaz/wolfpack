import { describe, expect, test } from "bun:test";
import { ASSET_VERSION, ASSET_VERSIONS, assets } from "../../src/public-assets";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { BUNDLE_BUDGETS } from "../../scripts/check-bundle-budgets";

describe("actual embedded browser asset budgets", () => {
  for (const [path, raw, gzip] of BUNDLE_BUDGETS) {
    const file = path.replace(/^public\//, "");
    test(`${file} shipped bytes meet existing raw/gzip caps`, () => {
      const content = assets.get(file)?.content;
      if (content === undefined) throw new Error(`missing shipped asset ${file}`);
      const bytes = typeof content === "string" ? Buffer.from(content) : content;
      expect(bytes.byteLength).toBeLessThanOrEqual(raw);
      expect(gzipSync(bytes, { level: 9 }).byteLength).toBeLessThanOrEqual(gzip);
    });
  }
  test("only the budgeted shell, Inbox and workspace stylesheets ship", () => {
    const styles = [...assets.keys()].filter(file => file.endsWith(".css"));
    expect(styles).toEqual(["inbox.css", "styles.css", "tree.css", "workspace.css"]);
    for (const file of [...styles, "inbox.bundle.js", "workspace.bundle.js", "tree.bundle.js"]) {
      expect(BUNDLE_BUDGETS.some(([path]) => path === `public/${file}`)).toBeTrue();
    }
  });
});

describe("per-asset browser cache versions", () => {
  test("index URLs use the corresponding content hash", () => {
    const html = assets.get("index.html")?.content;
    expect(typeof html).toBe("string");
    for (const file of ["styles.css", "ghostty-web.bundle.js", "ghostty-vt.wasm", "app.bundle.js"]) {
      expect(html as string).toContain(`/${file}?v=${ASSET_VERSIONS[file]}`);
    }
    expect(new Set(Object.values(ASSET_VERSIONS)).size).toBeGreaterThan(2);
  });

  test("the Inbox and Tree load versioned modules and stylesheets", () => {
    const html = assets.get("index.html")?.content;
    for (const [file, attribute] of [["inbox.bundle.js", "content"], ["inbox.css", "href"], ["tree.bundle.js", "content"], ["tree.css", "href"]] as const) {
      const version = ASSET_VERSIONS[file];
      expect(version).toMatch(/^[0-9a-f]{16}$/);
      expect(html).toContain(`${attribute}="/${file}?v=${version}"`);
    }
  });

  test("the plan dialog has its own versioned URL and loads only on demand", () => {
    const version = ASSET_VERSIONS["plan.bundle.js"];
    expect(version).toMatch(/^[0-9a-f]{16}$/);
    expect(assets.get("index.html")?.content).toContain(`content="/plan.bundle.js?v=${version}"`);
    expect(assets.get("app.bundle.js")?.content).not.toContain("Close plan details");
    expect(assets.get("sw.js")?.content).not.toContain("plan.bundle.js");
  });

  test("the lazy renderer references the same versioned binary as its preload", () => {
    const script = assets.get("ghostty-web.bundle.js")!.content as string;
    expect(script).toContain(`/ghostty-vt.wasm?v=${ASSET_VERSIONS["ghostty-vt.wasm"]}`);
    expect(script).not.toContain("data:application/wasm");
    expect(assets.get("ghostty-vt.wasm")!.mime).toBe("application/wasm");
  });

  test("service worker precaches the versioned shell URLs emitted by index", () => {
    const serviceWorker = assets.get("sw.js")?.content;
    expect(typeof serviceWorker).toBe("string");
    expect(serviceWorker).toContain(ASSET_VERSION);
    for (const file of ["styles.css", "app.bundle.js", "inbox.css", "inbox.bundle.js", "tree.css", "tree.bundle.js"]) {
      expect(serviceWorker as string).toContain(`"/${file}?v=${ASSET_VERSIONS[file]}"`);
    }
  });

  test("worker upgrades retire old shells, including HTML-only revisions, and keep offline reads isolated", async () => {
    const worker = assets.get("sw.js")!.content as string;
    const origin = "https://wolfpack.test";
    const unrelated = new Map([["/", "unrelated"]]);
    const stores = new Map([["other-app", unrelated], ["wolfpack-shell-v1", new Map([["/", "old"]])]]);
    const path = (request: string | Request) => typeof request === "string" ? request : request.url.slice(origin.length);
    const cached = (value?: string) => value === undefined ? undefined : new Response(value);
    const caches = {
      keys: async () => [...stores.keys()],
      delete: async (key: string) => stores.delete(key),
      match: async (request: Request | string) => cached([...stores.values()].map(store => store.get(path(request))).find(Boolean)),
      async open(key: string) {
        const store = stores.get(key) ?? new Map<string, string>();
        stores.set(key, store);
        return {
          addAll: async (urls: string[]) => { for (const url of urls) store.set(url, url === "/" ? html : url); },
          match: async (request: Request | string) => cached(store.get(path(request))),
          put: async (request: Request, response: Response) => store.set(path(request), await response.text()),
        };
      },
    };
    let html = "";
    let previousCache: string | undefined;
    for (const [revision, bundle] of [["first", "a"], ["second", "b"], ["third", "c"], ["html-only", "c"]]) {
      html = `index-${revision}`;
      const handlers = new Map<string, (event: Partial<FetchEvent>) => void>();
      const self = {
        location: { origin }, clients: { claim() {} }, skipWaiting() {},
        addEventListener: handlers.set.bind(handlers),
      };
      const source = worker.replaceAll(ASSET_VERSION, revision).replaceAll(ASSET_VERSIONS["app.bundle.js"], bundle);
      runInNewContext(source, { self, caches, URL, Response, fetch: async (request: Request) => {
        if (path(request) === "/extra.js") return new Response("runtime");
        if (path(request).startsWith("/ghostty-vt.wasm?")) return new Response("module");
        throw new Error("offline");
      } });
      async function dispatch(type: string, request?: Request) {
        const lifetime: Promise<unknown>[] = [];
        let response: Promise<Response> | undefined;
        handlers.get(type)!({ request, waitUntil: work => lifetime.push(work), respondWith: result => { response = Promise.resolve(result); } });
        const content = await (await response)?.text();
        await Promise.all(lifetime);
        return { content, persisted: lifetime.length > 0 };
      }
      await dispatch("install");
      if (previousCache) expect(stores.has(previousCache)).toBeTrue();
      await dispatch("activate");
      expect(stores.get("other-app")).toBe(unrelated);
      const shellKeys = [...stores.keys()].filter(key => key.startsWith("wolfpack-shell-"));
      expect(shellKeys).toHaveLength(1);
      expect(shellKeys[0]).not.toBe(previousCache);
      previousCache = shellKeys[0];
      const shell = stores.get(previousCache)!;
      const app = `/app.bundle.js?v=${bundle}`;
      expect([...shell.keys()].filter(url => url.startsWith("/app.bundle.js"))).toEqual([app]);
      const get = (url: string, mode: RequestMode, destination: RequestDestination) => dispatch("fetch", {
        url: origin + url, method: "GET", mode, destination,
      } as Request);
      expect((await get("/", "navigate", "document")).content).toBe(html);
      expect((await get(app, "cors", "script")).content).toBe(app);
      expect((await get("/extra.js", "cors", "script")).persisted).toBeTrue();
      expect(shell.get("/extra.js")).toBe("runtime");
      const wasm = `/ghostty-vt.wasm?v=${ASSET_VERSIONS["ghostty-vt.wasm"]}`;
      expect(shell.has(wasm)).toBeFalse();
      expect((await get(wasm, "cors", "")).persisted).toBeTrue();
      expect(await get(wasm, "cors", "")).toEqual({ content: "module", persisted: false });
    }
  });

  test("does not ship a standalone browser logic bundle", () => {
    const html = assets.get("index.html")?.content;
    const serviceWorker = assets.get("sw.js")?.content;

    expect(assets.has("wolfpack-lib.js")).toBeFalse();
    expect(ASSET_VERSIONS["wolfpack-lib.js"]).toBeUndefined();
    expect(html).not.toContain("wolfpack-lib.js");
    expect(serviceWorker).not.toContain("wolfpack-lib.js");
  });
});
