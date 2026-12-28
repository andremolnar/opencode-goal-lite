import { relative, sep } from "node:path"
import js from "@eslint/js"
import { defineConfig, globalIgnores } from "eslint/config"
import globals from "globals"
import ts from "typescript-eslint"

const root = import.meta.dirname
const typed = ["src/**/*.{ts,tsx}", "utility-scripts/**/*.ts", "test/**/*.ts"]
const conventions = {
  meta: { type: "problem", schema: [] },
  create(context) {
    return {
      Program(node) {
        const path = relative(root, context.filename).split(sep)
        const names = path.pop().split(".").slice(0, -1)
        if (path[0] === "src") names.push(...path)
        if (names.some(name => !/^[a-z][A-Za-z0-9]*$/.test(name))) {
          context.report({ node, message: "Use camelCase for source names, suffixes and source directories." })
        }
        for (const comment of context.sourceCode.getAllComments()) {
          const text = comment.value.trim()
          const url = URL.parse(text)
          if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || /\s/.test(text) ||
            !(/^(docs|developer|learn|reference)\./.test(url.hostname) ||
              /\/(api|docs?|guides?|issues?|manual|reference|specs?|wiki)(\/|$)/i.test(url.pathname))) {
            context.report({ loc: comment.loc, message: "Keep comments to one documentation or issue URL." })
          }
        }
      },
    }
  },
}

const restricted = (...names) => ["error", {
  globals: ["fetch", "document", "window", "process", "Bun", "require", ...names],
  checkGlobalObject: true,
}]
const imports = regex => ["error", { patterns: [
  { regex, message: "Pass saved facts into the panel. Keep host access in the adapter." },
] }]

export default defineConfig(
  globalIgnores([".impeccable/", ".opencode/", ".husky/", "dist/", "coverage/", "test-results/"]),
  {
    files: [...typed, "**/*.{js,mjs,cjs,jsx}"],
    extends: [js.configs.recommended],
    plugins: { plugin: { rules: { conventions } } },
    languageOptions: { globals: globals.nodeBuiltin },
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "error", reportUnusedInlineConfigs: "error" },
    rules: {
      "plugin/conventions": "error",
      "array-callback-return": "error",
      eqeqeq: "error",
      "no-promise-executor-return": "error",
      "no-unreachable-loop": "error",
    },
  },
  {
    files: typed,
    extends: [ts.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { project: ["./tsconfig.json", "./src/gui/tsconfig.json"], tsconfigRootDir: root } },
    rules: {
      "@typescript-eslint/ban-ts-comment": ["error", { "ts-expect-error": true }],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-confusing-non-null-assertion": "error",
      "@typescript-eslint/no-deprecated": "error",
      "@typescript-eslint/no-mixed-enums": "error",
      "@typescript-eslint/no-unnecessary-type-arguments": "error",
      "@typescript-eslint/no-unsafe-type-assertion": "error",
      "@typescript-eslint/no-unused-vars": ["error", { args: "all", argsIgnorePattern: "^_", caughtErrors: "all" }],
      "@typescript-eslint/restrict-template-expressions": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
    },
  },
  {
    files: ["test/**/*.{ts,mjs}"],
    rules: {
      "no-restricted-syntax": ["error", {
        selector: "CallExpression[callee.name=/^mkdtemp/] Literal[value=/^(\\/|[A-Za-z]:)/]",
        message: "Create temporary directories relative to tmpdir().",
      }],
    },
  },
  {
    files: ["src/**/*.{js,jsx,cjs,mjs}"],
    rules: { "no-restricted-syntax": ["error", { selector: "Program", message: "Use TypeScript for plugin code." }] },
  },
  {
    files: ["src/gui/**/*.{ts,tsx}"],
    languageOptions: { globals: { task: "readonly" } },
    rules: {
      "no-restricted-globals": restricted(),
      "no-restricted-imports": imports("^(?!\\./|@opencode/(?:plugin|ui)$)|/\\.\\./"),
      "no-restricted-syntax": ["error", "ImportExpression", "TSImportEqualsDeclaration"],
    },
  },
  {
    files: ["src/gui/model/**/*.{ts,tsx}"],
    rules: { "no-restricted-globals": restricted("task"), "no-restricted-imports": imports("^(?!\\./)|/\\.\\./") },
  },
  {
    files: ["src/gui/load.ts"],
    rules: { "no-restricted-imports": imports("^(?!\\./model/)|/\\.\\./") },
  },
)
