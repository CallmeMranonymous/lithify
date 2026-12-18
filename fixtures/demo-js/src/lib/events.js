import { EventEmitter } from "node:events";

export class ProgressTracker extends EventEmitter {
  constructor(total) {
    super();
    this.total = total;
    this.current = 0;
    this.finished = false;
  }

  step() {
    if (this.finished) return;
    this.current += 1;
    this.emit("progress", { current: this.current, total: this.total });
    if (this.current >= this.total) {
      this.finished = true;
      this.emit("done");
    }
  }

  reset() {
    this.current = 0;
    this.finished = false;
  }
}
