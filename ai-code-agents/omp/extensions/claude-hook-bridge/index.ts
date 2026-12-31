import { makeExtension } from "./bridge.ts"
import { readPredictions, readTaskRouting } from "./task-runtime.ts"

export default makeExtension({ taskRouting: readTaskRouting, predictions: readPredictions })
