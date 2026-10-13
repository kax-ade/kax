import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.resolve(process.argv[2]);
const metadata = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
if (metadata.name !== "@assistant-ui/react" || metadata.version !== "0.15.8") throw new Error("Expected @assistant-ui/react 0.15.8");
const own = new Set(["index.ts", "thread.ts", "composer.ts", "message.ts", "attachment.ts", "utils/Primitive.tsx", "utils/base.tsx", "context/react/utils/createContextStoreHook.ts"]);
const seen = new Set();
const dependencies = new Set();
function resolveImport(file, specifier) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
  for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const candidate = base + suffix;
    if (fs.existsSync(path.join(root, "src", candidate)) || fs.existsSync(path.join(source, "src", candidate))) return candidate;
  }
  throw new Error(`Cannot resolve ${specifier} from ${file}`);
}
function visit(file) {
  if (seen.has(file)) return;
  seen.add(file);
  const destination = path.join(root, "src", file);
  let content = fs.readFileSync(own.has(file) ? destination : path.join(source, "src", file), "utf8");
  if (!own.has(file)) {
    const helper = path.posix.relative(path.posix.dirname(file), "utils/base");
    content = content.replace(/from "(?:@radix-ui\/[^"]+|radix-ui)"/g, `from "${helper.startsWith(".") ? helper : `./${helper}`}"`);
    if (content.includes("useEffectEvent")) {
      content = content.replace(/import \{([^}]+)\} from "react";/g, (_, names) => {
        const remaining = names.split(",").map((name) => name.trim()).filter((name) => name !== "useEffectEvent");
        return remaining.length ? `import { ${remaining.join(", ")} } from "react";` : "";
      }).replace(/\buseEffectEvent\b/g, "useCallbackRef");
      content = `import { useCallbackRef } from "${helper.startsWith(".") ? helper : `./${helper}`}";\n${content}`;
    }
    content = content.replace(/^(export namespace .+)$/gm, "// eslint-disable-next-line @typescript-eslint/no-namespace -- upstream public types merge with the component export\n$1");
    content = `// Adapted from @assistant-ui/react 0.15.8 (MIT). See package LICENSE.\n${content}`;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content);
  }
  const syntax = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  function scan(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      if (specifier.startsWith(".")) visit(resolveImport(file, specifier));
      else dependencies.add(specifier);
    }
    ts.forEachChild(node, scan);
  }
  scan(syntax);
}
visit("index.ts");
console.log(`Imported ${seen.size - own.size} upstream files. External imports: ${[...dependencies].sort().join(", ")}`);
