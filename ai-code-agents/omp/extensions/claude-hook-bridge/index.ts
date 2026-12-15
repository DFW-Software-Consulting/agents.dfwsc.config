import { makeExtension } from "./bridge.ts"
import { readTaskRouting } from "./task-runtime.ts"

export default makeExtension({ taskRouting: readTaskRouting })
