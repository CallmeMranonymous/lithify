/** Exit code: the run stopped cleanly (usage or cost limit) and can resume. */
export const STOPPED_EXIT_CODE = 61;

export class PipelineError extends Error {
  override name = "PipelineError";
}

/** A clean, resumable stop: progress is saved, finished files are not redone. */
export class PipelineStopped extends Error {
  override name = "PipelineStopped";
  constructor(message: string, readonly reason: "usage-limit" | "cost-limit" | "auth") {
    super(message);
  }
}
