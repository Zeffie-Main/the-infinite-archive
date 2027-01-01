const source = "^(apps/(web|api|desktop)|packages/(shared|data))/src/";
const testFile = "\\.(test|spec)\\.[cm]?[jt]sx?$";
const serverPackages = "(^|/)(@mtg-tool/data|better-sqlite3|drizzle-orm|fastify)(/|$)";

export default {
  forbidden: [
    {
      name: "no-runtime-cycles",
      severity: "error",
      from: { path: source },
      to: { circular: true, viaOnly: { dependencyTypesNot: ["type-only"] } },
    },
    {
      name: "web-does-not-import-server",
      severity: "error",
      from: { path: "^apps/web/src/" },
      to: { path: `^apps/(api|desktop)/|^packages/data/|${serverPackages}` },
    },
    {
      name: "web-does-not-import-node",
      severity: "error",
      from: { path: "^apps/web/src/", pathNot: testFile },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "shared-is-independent",
      severity: "error",
      from: { path: "^packages/shared/src/" },
      to: { path: `^apps/|^packages/data/|${serverPackages}|(^|/)(react|react-dom)(/|$)` },
    },
    {
      name: "shared-does-not-import-node",
      severity: "error",
      from: { path: "^packages/shared/src/", pathNot: testFile },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "data-does-not-import-apps",
      severity: "error",
      from: { path: "^packages/data/src/" },
      to: { path: "^apps/|(^|/)(react|react-dom|fastify)(/|$)" },
    },
    {
      name: "api-does-not-import-web",
      severity: "error",
      from: { path: "^apps/api/src/" },
      to: { path: "^apps/(web|desktop)/|(^|/)(react|react-dom)(/|$)" },
    },
    {
      name: "desktop-does-not-import-app-code",
      severity: "error",
      from: { path: "^apps/desktop/src/", pathNot: testFile },
      to: { path: "^apps/(web|api)/|^packages/" },
    },
    {
      name: "production-does-not-import-tests",
      severity: "error",
      from: { path: source, pathNot: testFile },
      to: { path: testFile },
    },
    { name: "no-unresolved-source-imports", severity: "error", from: { path: source }, to: { couldNotResolve: true } },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)(dist|\\.local)/" },
    tsPreCompilationDeps: "specify",
    tsConfig: { fileName: "tsconfig.dependency-cruiser.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["types", "import", "node", "default"],
      mainFields: ["types", "module", "main"],
    },
  },
};
