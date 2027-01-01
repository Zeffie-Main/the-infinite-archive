// Packaging coherence for an explicitly trusted local proof. Not code signing,
// a held file lease, or any catalog/read/write/migration authority.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

// Bundle-relative base names that only the proof, acceptance or fixture profiles may carry.
export const productionForbiddenNames = [
  "runtime-proof-server",
  "named-collection-acceptance-server",
  "named-collection-api-fixture",
  "runtime-proof-fixture",
  "runtime-shell-proof.cjs",
  "runtime-shell-result.mjs",
  "run-runtime-shell-proof.mjs",
  "runtime-job.ps1",
  "runtime-job.cs",
];
const proofOnly = new Set([
  "apps/api/scripts/runtime-proof-server.js",
  "scripts/runtime-shell-proof.cjs",
  "scripts/runtime-shell-result.mjs",
  "scripts/run-runtime-shell-proof.mjs",
  "scripts/runtime-job.ps1",
  "scripts/runtime-job.cs",
]);
export const runtimeNodeFile = (platform = process.platform) =>
  platform === "win32" ? "runtime/node.exe" : "runtime/node";
const required = [
  runtimeNodeFile(),
  "apps/api/scripts/catalog-production-server.js",
  "apps/api/scripts/runtime-proof-server.js",
  "apps/api/src/index.js",
  "apps/api/src/maintenance-worker.js",
  "packages/data/scripts/catalog-production-application.js",
  "scripts/application-selection.mjs",
  "packages/data/drizzle/meta/_journal.json",
  "packages/data/scripts/catalog-production-bootstrap.ts",
  "packages/data/scripts/catalog-production-candidate.ts",
  "packages/data/scripts/catalog-production-candidate-replay.ts",
  "packages/data/scripts/catalog-production-candidate-schema.ts",
  "packages/data/scripts/catalog-production-conversion.ts",
  "packages/data/scripts/catalog-conversion-safety.ts",
  "packages/data/scripts/catalog-migration-audit.ts",
  "packages/data/scripts/catalog-migration-split-converter.ts",
  "pnpm-lock.yaml",
  "data/rules-profiles/commander-2026-09-25-v2.json",
  "data/rules-profiles/modern-2026-09-25-v1.json",
  "data/precons/precons.json",
  "scripts/runtime-shell-proof.cjs",
  "scripts/runtime-shell-result.mjs",
  "scripts/run-runtime-shell-proof.mjs",
  "scripts/runtime-bundle-integrity.mjs",
  "scripts/runtime-job.ps1",
  "scripts/runtime-job.cs",
];
export const licenseText = (metadata) => {
  const value = metadata.license ?? metadata.licenses;
  const text = Array.isArray(value) ? value.map((item) => item?.type ?? item).join(" OR ") : (value?.type ?? value);
  return typeof text === "string" && text ? text : null;
};
// Staging refuses a copied package with no licence, one the pinned inventory does not list, or changed notice bytes.
export function checkNoticeInventory(entries, pins) {
  for (const entry of entries) {
    const id = `${entry.name}@${entry.version}`;
    assert(entry.declaredLicense, `Package ${id} declares no licence`);
    const pin = pins[id];
    assert(pin, `Package ${id} is not in the pinned notice inventory`);
    assert.equal(entry.declaredLicense, pin.license, `Declared licence changed for ${id}`);
    const notices = Object.fromEntries(entry.rootNoticeFiles.map((file) => [file.file, file.sha256]));
    assert.deepEqual(notices, pin.notices, `Notice bytes changed for ${id}`);
  }
}
// Pinned from reviewed production staging; recorded for notice review, not legal clearance.
export const runtimeNoticePins = {
  "@fastify/accept-negotiator@2.1.0": {
    license: "MIT",
    notices: {
      LICENSE: "e2d09f74a77005e85e9f9bd501e3b7599ccae19d918538461196dde42f7f1b97",
    },
  },
  "@fastify/ajv-compiler@4.0.6": {
    license: "MIT",
    notices: {
      LICENSE: "e2d09f74a77005e85e9f9bd501e3b7599ccae19d918538461196dde42f7f1b97",
    },
  },
  "@fastify/error@4.2.0": {
    license: "MIT",
    notices: {
      LICENSE: "ec99456b6f97f7e559790df166a17a2418dbdbf595d63502792a5ce661f1346c",
    },
  },
  "@fastify/fast-json-stringify-compiler@5.1.0": {
    license: "MIT",
    notices: {
      LICENSE: "e2d09f74a77005e85e9f9bd501e3b7599ccae19d918538461196dde42f7f1b97",
    },
  },
  "@fastify/forwarded@3.0.2": {
    license: "MIT",
    notices: {
      LICENSE: "9276503e39bdcaad7d26993fae17b1e82d7ef65cf0fe0ae54c361bbc6cbc33da",
    },
  },
  "@fastify/merge-json-schemas@0.2.1": {
    license: "MIT",
    notices: {
      LICENSE: "a5b84e79d71db5b8baef48e7c04143ca70117ee0a0b637133c02ab63a79fa6c7",
    },
  },
  "@fastify/proxy-addr@5.1.0": {
    license: "MIT",
    notices: {
      LICENSE: "2b78f11c8624f013751e54a34d87e8b5be5dd525dff65c7cda86f5439ed8bf8e",
    },
  },
  "@fastify/send@4.1.1": {
    license: "MIT",
    notices: {
      LICENSE: "1756787cdb2b0e68ef6c927c41f16f60dea0e31b282fe5378babde842ad1842b",
    },
  },
  "@fastify/static@10.1.3": {
    license: "MIT",
    notices: {
      LICENSE: "ba9677e5a34c2738c26b36bb478f95e0369cac48fbe68a01a91fd5c7972f2043",
    },
  },
  "@lukeed/ms@2.0.2": {
    license: "MIT",
    notices: {
      license: "9a9edad7baae52622bddf3c15b2ef8a33d2c89f2d25408ad13e8a7481c6b0c97",
    },
  },
  "@pinojs/redact@0.4.0": {
    license: "MIT",
    notices: {
      LICENSE: "58d4023bfbed5fb530c5bb8d44641299eac62c850267415ec939cc42dea87e4f",
    },
  },
  "abstract-logging@2.0.1": {
    license: "MIT",
    notices: {},
  },
  "ajv-formats@3.0.1": {
    license: "MIT",
    notices: {
      LICENSE: "9df3bb69929a3b650ed73b3bfa1756725aaff0ac296461605753547004eafeaf",
    },
  },
  "ajv@8.20.0": {
    license: "MIT",
    notices: {
      LICENSE: "a05350a88e318e4f5f2c2a1ff1e2e88daa4dd38e6e78b71cccae422bdc762cc3",
    },
  },
  "atomic-sleep@1.0.0": {
    license: "MIT",
    notices: {
      LICENSE: "8d58741278b289a7f4b6dde2d6273fca7711b9849452c477933d1cccd03db1e7",
    },
  },
  "avvio@9.3.0": {
    license: "MIT",
    notices: {
      LICENSE: "0dae13c0bb4d8c6dc73d7d49ddecdba7f56075975ffb2ee17050c63f3f3666f0",
    },
  },
  "balanced-match@4.0.4": {
    license: "MIT",
    notices: {
      "LICENSE.md": "d408f38ffa3355c5faec517153295338892eb0f1ea43f57874bb23c6075979b5",
    },
  },
  "base64-js@1.5.1": {
    license: "MIT",
    notices: {
      LICENSE: "5b37224c080cdcc97c871ada971c224e9926370fe74f11b539aa1cf9f3b1aca1",
    },
  },
  "better-sqlite3@12.6.2": {
    license: "MIT",
    notices: {
      LICENSE: "09856b52897c91ab67e7456ef43067019f31dfd3b87fda72e655736b1ebdee55",
    },
  },
  "bindings@1.5.0": {
    license: "MIT",
    notices: {
      "LICENSE.md": "85fde19744c84cfacb04aed732c0392ba221231b26090d3271d2ed865bfc0792",
    },
  },
  "bl@4.1.0": {
    license: "MIT",
    notices: {
      "LICENSE.md": "9377db95383c8befacf05c6e465d969d756edf178487ca1344fdf3ba147c596f",
    },
  },
  "brace-expansion@5.0.9": {
    license: "MIT",
    notices: {
      LICENSE: "9c63a23124d68cd30cd316a94a1a0bca34f032786df6df69fc4b5f136bac8d2e",
    },
  },
  "buffer@5.7.1": {
    license: "MIT",
    notices: {
      LICENSE: "06bafa45fdad2579ba0e43b0c9b2c6290287c99c4203c300254a462b38a307f6",
    },
  },
  "chownr@1.1.4": {
    license: "ISC",
    notices: {
      LICENSE: "4ec3d4c66cd87f5c8d8ad911b10f99bf27cb00cdfcff82621956e379186b016b",
    },
  },
  "content-disposition@2.0.1": {
    license: "MIT",
    notices: {
      LICENSE: "bd47ce7b88c7759630d1e2b9fcfa170a0f1fde522be09e13fb1581a79d090400",
    },
  },
  "cookie@1.1.1": {
    license: "MIT",
    notices: {
      LICENSE: "c02110eedc16c7114f1a9bdc026c65626ce1d9c7e27fd51a8e0feee8a48a6858",
    },
  },
  "decompress-response@6.0.0": {
    license: "MIT",
    notices: {
      license: "5c932d88256b4ab958f64a856fa48e8bd1f55bc1d96b8149c65689e0c61789d3",
    },
  },
  "deep-extend@0.6.0": {
    license: "MIT",
    notices: {
      LICENSE: "e17120ad3deff741c2ca5cbe511971ca33971a1ba6e49694c6498309bb2680b9",
    },
  },
  "depd@2.0.0": {
    license: "MIT",
    notices: {
      LICENSE: "bd134b41da59e452fb5a1d366b660886f741c87c2bf9428e93764c419fbc40f5",
    },
  },
  "dequal@2.0.3": {
    license: "MIT",
    notices: {
      license: "306fa513e39b23a6e8747520de761809d206b99800ef41907b530226574c59ae",
    },
  },
  "detect-libc@2.1.2": {
    license: "Apache-2.0",
    notices: {
      LICENSE: "b40930bbcf80744c86c46a12bc9da056641d722716c378f5659b9e555ef833e1",
    },
  },
  "drizzle-orm@0.45.2": {
    license: "Apache-2.0",
    notices: {},
  },
  "end-of-stream@1.4.5": {
    license: "MIT",
    notices: {
      LICENSE: "3fe8d55a98dbf260eace67c00cf9bc53edb46234e840098a0b93df3096b97fb6",
    },
  },
  "escape-html@1.0.3": {
    license: "MIT",
    notices: {
      LICENSE: "255aa557a1f55224ce522f311629c0bf20854740a67955cefd798fbd1d3d1ded",
    },
  },
  "expand-template@2.0.3": {
    license: "(MIT OR WTFPL)",
    notices: {
      LICENSE: "0967624813244bf47da346449804af853437433cbdeb8c977f1e0d4bd14e0a3b",
    },
  },
  "fast-decode-uri-component@1.0.1": {
    license: "MIT",
    notices: {
      LICENSE: "27384b39baee4b476fb876670a75f282286fa55658bf0db14639621dd3801c9a",
    },
  },
  "fast-deep-equal@3.1.3": {
    license: "MIT",
    notices: {
      LICENSE: "7bf9b2de73a6b356761c948d0e9eeb4be6c1270bd04c79cd489c1e400ffdfc1a",
    },
  },
  "fast-json-stringify@7.0.1": {
    license: "MIT",
    notices: {
      LICENSE: "b08de5bb7b21f44a8358edf74febe50c75ef2a1e5470e06c8919eb934cba067c",
    },
  },
  "fast-querystring@1.1.2": {
    license: "MIT",
    notices: {
      LICENSE: "4f8cf48502224399442f7eadd8620d96ef18125f9beb4949c53084ab3b05a4d4",
    },
  },
  "fast-uri@3.1.7": {
    license: "BSD-3-Clause",
    notices: {
      LICENSE: "b010b0dfdfdb23d7396e03b82cd4621fc9bb8f95d6b0aea70b9c24e12074c786",
    },
  },
  "fast-uri@4.1.4": {
    license: "BSD-3-Clause",
    notices: {
      LICENSE: "b010b0dfdfdb23d7396e03b82cd4621fc9bb8f95d6b0aea70b9c24e12074c786",
    },
  },
  "fastify-plugin@6.0.0": {
    license: "MIT",
    notices: {
      LICENSE: "ba9677e5a34c2738c26b36bb478f95e0369cac48fbe68a01a91fd5c7972f2043",
    },
  },
  "fastify@5.12.4": {
    license: "MIT",
    notices: {
      LICENSE: "23c91863859171455a536380991b4160fee4e19e2d8dc353ecf7143cc4e53ca2",
    },
  },
  "fastq@1.20.3": {
    license: "ISC",
    notices: {
      LICENSE: "c3367f6d01a79d368fc4fbb41b3615fcd92f243d6597ab96742f6f976f9325af",
    },
  },
  "file-uri-to-path@1.0.0": {
    license: "MIT",
    notices: {
      LICENSE: "75070206e4ee2a749be52444cecc05101ca8d314c9d6d335ff914046cbf086a0",
    },
  },
  "find-my-way@9.9.0": {
    license: "MIT",
    notices: {
      LICENSE: "693f9539655acc1847add1ccd364312ba570bf8ce84706b6059e7e0b5ceb90e6",
    },
  },
  "fs-constants@1.0.0": {
    license: "MIT",
    notices: {
      LICENSE: "2281f2db407bdbb54f069eec38128b2dee2c0c952f52b786ef1faecb81767b3c",
    },
  },
  "github-from-package@0.0.0": {
    license: "MIT",
    notices: {
      LICENSE: "435a6722c786b0a56fbe7387028f1d9d3f3a2d0fb615bb8fee118727c3f59b7b",
    },
  },
  "glob@13.0.6": {
    license: "BlueOak-1.0.0",
    notices: {
      "LICENSE.md": "a49c9ba464796f65b59fca3f1e6ca40912df1e859f575383223f7ec6c5baae09",
    },
  },
  "http-errors@2.0.1": {
    license: "MIT",
    notices: {
      LICENSE: "dcb94ff9b1e037a847bc20589dc81a1066d041fd4c16deb18b0fa968c66cf395",
    },
  },
  "ieee754@1.2.1": {
    license: "BSD-3-Clause",
    notices: {
      LICENSE: "18d45466ba3253deae04667e267a91ea8de8548f18c1125264d1c9db28194cc1",
    },
  },
  "inherits@2.0.4": {
    license: "ISC",
    notices: {
      LICENSE: "5ffe28e7ade7d8f10d85d5337a73fd793dac5c462fb9a28fbf8c5046c7fbca3b",
    },
  },
  "ini@1.3.8": {
    license: "ISC",
    notices: {
      LICENSE: "4ec3d4c66cd87f5c8d8ad911b10f99bf27cb00cdfcff82621956e379186b016b",
    },
  },
  "ipaddr.js@2.5.0": {
    license: "MIT",
    notices: {
      LICENSE: "62568a2d1337b77171ecca9db10579163446de1ba6151678e81f06cdc199971b",
    },
  },
  "json-schema-ref-resolver@3.0.0": {
    license: "MIT",
    notices: {
      LICENSE: "0943b637252a9c6f1a062c77063aa58213ae93a18d5445f2fb77d1de7c60dc12",
    },
  },
  "json-schema-traverse@1.0.0": {
    license: "MIT",
    notices: {
      LICENSE: "7bf9b2de73a6b356761c948d0e9eeb4be6c1270bd04c79cd489c1e400ffdfc1a",
    },
  },
  "light-my-request@6.6.0": {
    license: "BSD-3-Clause",
    notices: {
      LICENSE: "c59ffead4ccbc72ddc3258c23d608bc6f10cea5241038ca8d39cdd7d7e7667c9",
    },
  },
  "lru-cache@11.5.2": {
    license: "BlueOak-1.0.0",
    notices: {
      "LICENSE.md": "8a1af140fdfbf5afd3df27f7e662f989c5b963a300020dfafce42033cae9e004",
    },
  },
  "mime@3.0.0": {
    license: "MIT",
    notices: {
      LICENSE: "8f2658c03422c408b2b2ce4d151decc3b1a6fd3d86e5ca9433777bccdcdf75a2",
    },
  },
  "mimic-response@3.1.0": {
    license: "MIT",
    notices: {
      license: "5c932d88256b4ab958f64a856fa48e8bd1f55bc1d96b8149c65689e0c61789d3",
    },
  },
  "minimatch@10.2.6": {
    license: "BlueOak-1.0.0",
    notices: {
      "LICENSE.md": "2c7c5d22ed5a8ee968c64757710979afcd77438c48b4a265b94e615babd8a901",
    },
  },
  "minimist@1.2.8": {
    license: "MIT",
    notices: {
      LICENSE: "435a6722c786b0a56fbe7387028f1d9d3f3a2d0fb615bb8fee118727c3f59b7b",
    },
  },
  "minipass@7.1.3": {
    license: "BlueOak-1.0.0",
    notices: {
      "LICENSE.md": "8a1af140fdfbf5afd3df27f7e662f989c5b963a300020dfafce42033cae9e004",
    },
  },
  "mkdirp-classic@0.5.3": {
    license: "MIT",
    notices: {
      LICENSE: "a255b85c1a510ecfe660c4d442ecdbc1e9d07f4b4d3d7f90443f7e5570591e0a",
    },
  },
  "napi-build-utils@2.0.0": {
    license: "MIT",
    notices: {
      LICENSE: "9c6a91d2847bd9bfd493c1ca87b9c3f96302cfd069667e6dd4a6278e69a33a31",
    },
  },
  "node-abi@3.96.0": {
    license: "MIT",
    notices: {
      LICENSE: "9a508cd4122f2dc1cc39f8ab0b6950efbc49fb087a581c7177a4b8c9d5d0d6a1",
    },
  },
  "on-exit-leak-free@2.1.2": {
    license: "MIT",
    notices: {
      LICENSE: "47404ffc18f1267832bc0623857871de5a3a93ebb19693f5e1b963af91fab54b",
    },
  },
  "once@1.4.0": {
    license: "ISC",
    notices: {
      LICENSE: "4ec3d4c66cd87f5c8d8ad911b10f99bf27cb00cdfcff82621956e379186b016b",
    },
  },
  "path-scurry@2.0.2": {
    license: "BlueOak-1.0.0",
    notices: {
      "LICENSE.md": "8a1af140fdfbf5afd3df27f7e662f989c5b963a300020dfafce42033cae9e004",
    },
  },
  "pino-abstract-transport@3.0.0": {
    license: "MIT",
    notices: {
      LICENSE: "31f005ecff86a12a1351f4c2cb1133267c0b152546b08cd6fa4bdeb1943e00cd",
    },
  },
  "pino-std-serializers@7.1.0": {
    license: "MIT",
    notices: {
      LICENSE: "6206673d24786f09656f7a480b7c50af289e9690963aaa135af5b626de5250df",
    },
  },
  "pino@10.3.1": {
    license: "MIT",
    notices: {
      LICENSE: "d4eb00c3ef2fa54cdf05d167b15e994bc67226a7998e090e22a0bc8b16223a6c",
    },
  },
  "prebuild-install@7.1.3": {
    license: "MIT",
    notices: {
      LICENSE: "0aa9add6a9158efad3e6649e3affd607c7e2629f6677af19f9988c8fbb0757b0",
    },
  },
  "process-warning@4.0.1": {
    license: "MIT",
    notices: {
      LICENSE: "d9726abc9eff9496f3ecb5302e70756f310db24a01c7ddd20f541143bf5576ad",
    },
  },
  "process-warning@5.1.0": {
    license: "MIT",
    notices: {
      LICENSE: "8d3c1dd501e056405ab56f4ad87b987070d55d1fe814616584ec2360045f9017",
    },
  },
  "pump@3.0.4": {
    license: "MIT",
    notices: {
      LICENSE: "3fe8d55a98dbf260eace67c00cf9bc53edb46234e840098a0b93df3096b97fb6",
    },
  },
  "quick-format-unescaped@4.0.4": {
    license: "MIT",
    notices: {
      LICENSE: "5ac141bfc70bec8f40838502436bfcb85e3f4c24377e41b9ddef07bdd6aa51bc",
    },
  },
  "rc@1.2.8": {
    license: "(BSD-2-Clause OR MIT OR Apache-2.0)",
    notices: {
      "LICENSE.APACHE2": "e8734448285a2dd773d40136ed5d5e8163a70701dd540cdc796cfca232f67d55",
      "LICENSE.BSD": "65e7e4d223688c601f42959defde380f8c4aa677fa4706da3b4a53f129bd78a3",
      "LICENSE.MIT": "d72dea1a8cdf3f4dfa2f594253d0c5b37baefc76e806f5ecb0e426393edcd505",
    },
  },
  "readable-stream@3.6.2": {
    license: "MIT",
    notices: {
      LICENSE: "ec62dc96da0099b87f4511736c87309335527fb7031639493e06c95728dc8c54",
    },
  },
  "real-require@0.2.0": {
    license: "MIT",
    notices: {
      "LICENSE.md": "cbf263504e800cf09f99962cce8497b76eef79c3526bca434b90c3ef4c17220d",
    },
  },
  "real-require@1.0.0": {
    license: "MIT",
    notices: {
      "LICENSE.md": "cbf263504e800cf09f99962cce8497b76eef79c3526bca434b90c3ef4c17220d",
    },
  },
  "require-from-string@2.0.2": {
    license: "MIT",
    notices: {
      license: "6ee0feb1f6ef996ff5a68600f8cf98909cf412d39ef3cdceaefd87d636fa1b7f",
    },
  },
  "ret@0.5.0": {
    license: "MIT",
    notices: {
      LICENSE: "bfc2c678db20d806b3787956f607a1509da5fca45b4d40a97c671cbee737159d",
    },
  },
  "reusify@1.1.0": {
    license: "MIT",
    notices: {
      LICENSE: "93a1506953b08ad4874e1cc0971a1d2ac387ca510da91e4d05e460a6c4966fa3",
    },
  },
  "rfdc@1.4.1": {
    license: "MIT",
    notices: {
      LICENSE: "1ce941682a96c7b898ecd125d0f2e22319758ea6f3adbf498a65d649b0f3f7dd",
    },
  },
  "safe-buffer@5.2.1": {
    license: "MIT",
    notices: {
      LICENSE: "c7cc929b57080f4b9d0c6cf57669f0463fc5b39906344dfc8d3bc43426b30eac",
    },
  },
  "safe-regex2@5.1.1": {
    license: "MIT",
    notices: {
      LICENSE: "3871c31d0cc373951d836b8bb97275a2227f8af7464df7c51bc3f98769b87653",
    },
  },
  "safe-stable-stringify@2.5.0": {
    license: "MIT",
    notices: {
      LICENSE: "3a6d6de49d284a36c5d271ef0e62eca1838cc460dd7630e3f2c347c8f5b2232a",
    },
  },
  "secure-json-parse@4.1.0": {
    license: "BSD-3-Clause",
    notices: {
      LICENSE: "d490035c46547ddc88330bc0b42fcd89eabfd66435c4291352d1b9b68d62c729",
    },
  },
  "semver@7.8.5": {
    license: "ISC",
    notices: {
      LICENSE: "4ec3d4c66cd87f5c8d8ad911b10f99bf27cb00cdfcff82621956e379186b016b",
    },
  },
  "set-cookie-parser@2.7.2": {
    license: "MIT",
    notices: {
      LICENSE: "c5c6c5183a789d122f267c405f685037efb87e27fcde28ab1dd7378a2d2f5962",
    },
  },
  "setprototypeof@1.2.0": {
    license: "ISC",
    notices: {
      LICENSE: "76d6d1ea0c268da37dd3c961b4fcfb23dee8417fff9e8786d4d44c585b781b69",
    },
  },
  "simple-concat@1.0.1": {
    license: "MIT",
    notices: {
      LICENSE: "d4c2065e2b936e62a4eb400efb4576edec9ca1388a9f78aa288e147275e7bc8b",
    },
  },
  "simple-get@4.0.1": {
    license: "MIT",
    notices: {
      LICENSE: "d4c2065e2b936e62a4eb400efb4576edec9ca1388a9f78aa288e147275e7bc8b",
    },
  },
  "sonic-boom@4.2.1": {
    license: "MIT",
    notices: {
      LICENSE: "db5c3795cb080810fed0380bf4d6adef3f81579e8ae3a867d3c2abab2329db9d",
    },
  },
  "split2@4.2.0": {
    license: "ISC",
    notices: {
      LICENSE: "c372ef2fa1dfcb124ed807609751e75e3a009f108c5724916b489288fcb88a0c",
    },
  },
  "statuses@2.0.2": {
    license: "MIT",
    notices: {
      LICENSE: "512cfa4d5e7a7569c7ae4dd95241cb6ae2aaf648ef9ebd080c01bd24868d26e9",
    },
  },
  "string_decoder@1.3.0": {
    license: "MIT",
    notices: {
      LICENSE: "11f2aafb37d06b3ee5bdaf06e9811141d0da05263c316f3d627f45c20d43261b",
    },
  },
  "strip-json-comments@2.0.1": {
    license: "MIT",
    notices: {
      license: "6fb9754611c20f6649f68805e8c990e83261f29316e29de9e6cedae607b8634c",
    },
  },
  "tar-fs@2.1.5": {
    license: "MIT",
    notices: {
      LICENSE: "3fe8d55a98dbf260eace67c00cf9bc53edb46234e840098a0b93df3096b97fb6",
    },
  },
  "tar-stream@2.2.0": {
    license: "MIT",
    notices: {
      LICENSE: "3fe8d55a98dbf260eace67c00cf9bc53edb46234e840098a0b93df3096b97fb6",
    },
  },
  "thread-stream@4.2.0": {
    license: "MIT",
    notices: {
      LICENSE: "47404ffc18f1267832bc0623857871de5a3a93ebb19693f5e1b963af91fab54b",
    },
  },
  "toad-cache@3.7.4": {
    license: "MIT",
    notices: {
      LICENSE: "644304c533dee96438937c0bdcbb49897d80fd8df3be4573f3c57b9c2ca22587",
    },
  },
  "toidentifier@1.0.1": {
    license: "MIT",
    notices: {
      LICENSE: "a832d679750e49ab433626ab196350b89964b60eb0d3edd3341887c7d5f4c128",
    },
  },
  "tunnel-agent@0.6.0": {
    license: "Apache-2.0",
    notices: {
      LICENSE: "d446a8c73d7bbe4872d6524b15ae206f9a2d7eb53f8c9cb6e6c893a43acc5276",
    },
  },
  "util-deprecate@1.0.2": {
    license: "MIT",
    notices: {
      LICENSE: "0154425673db15cdfa80ecba2c9b1f1a867f7197a006764712849bfc3a93cbb7",
    },
  },
  "wrappy@1.0.2": {
    license: "ISC",
    notices: {
      LICENSE: "4ec3d4c66cd87f5c8d8ad911b10f99bf27cb00cdfcff82621956e379186b016b",
    },
  },
  "zod@4.6.2": {
    license: "MIT",
    notices: {
      LICENSE: "3f1189b28e3866e0d979968d466b78f813f76827cfdca1fbb124cc0a5c8841f8",
    },
  },
};
/**
 * The installer is a release artifact beside the bundle, never part of its
 * inventory. Report its exact bytes so a build or check can record them.
 */
export async function describeInstaller(file) {
  const path = resolve(file);
  const info = await lstat(path);
  assert(
    info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size > 0,
    "Installer must be a non-empty ordinary single-link file",
  );
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { path, size: info.size, sha256: hash.digest("hex") };
}
function assertPortablePath(path) {
  assert(typeof path === "string" && path.length > 0 && path.length < 1024, "Invalid bundle path");
  assert(
    path
      .split("/")
      .every(
        (part) =>
          part &&
          !/[<>:"\\|?*\u0000-\u001f]/u.test(part) &&
          !/[. ]$/u.test(part) &&
          !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part),
      ),
    "Non-portable bundle path",
  );
  assert(path !== "runtime-proof.json", "Manifest cannot inventory itself");
}
export async function verifyRuntimeBundle(directory, platform = process.platform) {
  const root = resolve(directory);
  const rootInfo = await lstat(root);
  assert(rootInfo.isDirectory() && !rootInfo.isSymbolicLink(), "Bundle root must be an ordinary directory");
  const manifestPath = join(root, "runtime-proof.json"),
    manifestInfo = await lstat(manifestPath);
  assert(
    manifestInfo.isFile() &&
      !manifestInfo.isSymbolicLink() &&
      manifestInfo.nlink === 1 &&
      manifestInfo.size <= 32 * 1024 * 1024,
    "Invalid runtime manifest file",
  );
  const bytes = await readFile(manifestPath),
    manifest = JSON.parse(bytes.toString("utf8"));
  assert.equal(manifest.format, "archive-runtime-proof-v1");
  for (const [key, value] of Object.entries({
    node: process.version,
    abi: process.versions.modules,
  }))
    assert.equal(manifest[key], value, `Runtime ${key} mismatch`);
  assert(
    typeof manifest.platform === "string" && manifest.platform && typeof manifest.arch === "string" && manifest.arch,
    "Runtime manifest is missing platform or arch",
  );
  assert(
    manifest.platform === platform && manifest.arch === process.arch,
    `This bundle was made for ${manifest.platform} ${manifest.arch}, not ${platform} ${process.arch}`,
  );
  assert.equal(manifest.excludesPrivateData, true);
  assert.equal(manifest.installer, false);
  assert(
    Array.isArray(manifest.files) && manifest.files.length > 0 && manifest.files.length <= 100000,
    "Invalid runtime inventory",
  );
  const expected = new Map(),
    folded = new Set();
  let totalBytes = 0;
  for (const file of manifest.files) {
    assert(file && typeof file === "object", "Invalid inventory record");
    assertPortablePath(file.path);
    assert(!folded.has(file.path.toLowerCase()), "Duplicate or case-colliding bundle path");
    folded.add(file.path.toLowerCase());
    assert(
      Number.isSafeInteger(file.size) &&
        file.size >= 0 &&
        typeof file.sha256 === "string" &&
        /^[a-f0-9]{64}$/u.test(file.sha256),
      "Invalid inventory bytes",
    );
    expected.set(file.path, file);
    totalBytes += file.size;
    assert(Number.isSafeInteger(totalBytes), "Invalid inventory total");
  }
  assert.equal(manifest.totalBytes, totalBytes, "Inventory byte total mismatch");
  assert.equal(manifest.entry, "apps/api/scripts/catalog-production-server.js");
  const production = manifest.profile === "production";
  for (const path of [runtimeNodeFile(platform), ...required.filter((path) => path !== runtimeNodeFile())])
    if (!production || !proofOnly.has(path)) assert(expected.has(path), "Missing required proof asset");
  if (production) {
    assert(expected.has("runtime/third-party-inventory.json"), "Production bundle needs its notice inventory");
    for (const path of expected.keys())
      assert(
        !productionForbiddenNames.some(
          (name) =>
            path
              .split("/")
              .at(-1)
              .replace(/\.(?:ts|js)$/u, "") === name.replace(/\.(?:ts|js)$/u, ""),
        ),
        "Proof, acceptance or fixture entry in production bundle",
      );
  }
  let found = 0;
  async function inspect(path = "") {
    for (const name of await readdir(join(root, path))) {
      const key = path ? `${path}/${name}` : name,
        absolute = join(root, key),
        info = await lstat(absolute);
      assert(!info.isSymbolicLink(), "Bundle links are unsupported");
      if (info.isDirectory()) {
        assertPortablePath(key);
        await inspect(key);
        continue;
      }
      assert(info.isFile() && info.nlink === 1, "Bundle inputs must be ordinary single-link files");
      if (key === runtimeNodeFile(platform) && platform !== "win32")
        assert((info.mode & 0o111) !== 0, "runtime/node is not executable");
      if (key === "runtime-proof.json") continue;
      const record = expected.get(key);
      assert(record, "Unexpected bundle file");
      assert.equal(info.size, record.size, "Bundle file size mismatch");
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(absolute)) hash.update(chunk);
      assert.equal(hash.digest("hex"), record.sha256, "Bundle file hash mismatch");
      found++;
    }
  }
  await inspect();
  assert.equal(found, expected.size, "Bundle file missing");
  assert.deepEqual(await readFile(manifestPath), bytes, "Runtime manifest changed during verification");
  return {
    format: "archive-runtime-integrity-v1",
    files: found,
    totalBytes,
    manifestSha256: createHash("sha256").update(bytes).digest("hex"),
    authenticity: false,
    heldLease: false,
  };
}
