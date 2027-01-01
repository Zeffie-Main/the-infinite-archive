import { allExtensions } from "dependency-cruiser";

for (const extension of [".ts", ".tsx"]) {
  if (!allExtensions.some((parser) => parser.extension === extension && parser.available)) {
    console.error(
      `Architecture verification cannot parse ${extension} files. Run pnpm install --frozen-lockfile; do not accept an empty scan.`,
    );
    process.exitCode = 1;
  }
}
