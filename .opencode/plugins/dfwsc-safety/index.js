// OpenCode loads a local plugin from index.js. The plugin itself is plugin.mjs, which project
// formatters and lint-staged globs commonly skip, so the managed code stays byte-identical.
export { default, setup } from "./plugin.mjs";
