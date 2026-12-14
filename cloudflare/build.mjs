import * as esbuild from "esbuild";

const test = process.argv.includes("--test");
await esbuild.build({
  entryPoints: ["src.js"],
  bundle: true,
  format: "esm",
  outfile: test ? "worker.test.js" : "worker.js",
  external: test ? [] : ["./webp_enc_simd.wasm", "./webp_dec.wasm"],
  plugins: test ? [{
    name: "wasm-stub",
    setup(build) {
      build.onResolve({ filter: /\.wasm$/ }, () => ({
        path: "wasm-stub", namespace: "stub",
      }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: "export default null;", loader: "js",
      }));
    },
  }] : [],
});
console.log(test ? "built worker.test.js" : "built worker.js");
