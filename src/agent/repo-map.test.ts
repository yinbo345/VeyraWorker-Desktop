import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildRepoMap } from "./repo-map";

async function makeRepo(sourceFileCount = 2): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "repo-map-"));
  await mkdir(path.join(root, "src", "nested"), { recursive: true });
  await mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
  await writeFile(
    path.join(root, "src", "a.ts"),
    [
      "export function foo() {}",
      "export class Bar {}",
      "const answer = 1;",
      "  function inner() {}", // 缩进 = 非顶层，不应出现在 map 里
    ].join("\n"),
  );
  await writeFile(path.join(root, "src", "nested", "b.py"), "class Baz:\n    pass\n");
  await writeFile(
    path.join(root, "node_modules", "pkg", "ignored.ts"),
    "export const nope = 1;\n",
  );
  await writeFile(path.join(root, "README.md"), "# hi\n");
  for (let index = 2; index < sourceFileCount; index += 1) {
    await writeFile(path.join(root, "src", `extra${index}.ts`), `export const extra${index} = ${index};\n`);
  }
  return root;
}

describe("repo map", () => {
  it("returns null for a missing directory", async () => {
    const missing = path.join(tmpdir(), `repo-map-missing-${Date.now()}`);
    expect(await buildRepoMap(missing)).toBeNull();
  });

  it("lists top-level symbols and skips ignored dirs and non-source files", async () => {
    const root = await makeRepo();
    try {
      const map = await buildRepoMap(root);
      expect(map).toBeTruthy();
      expect(map).toContain("src/");
      expect(map).toContain("foo");
      expect(map).toContain("Bar");
      expect(map).toContain("answer");
      expect(map).toContain("Baz");
      expect(map).not.toContain("node_modules");
      expect(map).not.toContain("README.md");
      expect(map).not.toContain("nope");
      expect(map).not.toContain("inner");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("caps the number of scanned source files", async () => {
    const root = await makeRepo(25);
    try {
      const map = await buildRepoMap(root, { maxFiles: 20 });
      expect(map).toContain("[repo map capped at 20 source files]");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
