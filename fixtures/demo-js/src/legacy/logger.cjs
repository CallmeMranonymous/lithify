const { format } = require("node:util");

class Logger {
  constructor(namespace) {
    this.namespace = namespace;
    this.lines = [];
  }

  info(message, ...args) {
    this.write("INFO", message, args);
  }

  warn(message, ...args) {
    this.write("WARN", message, args);
  }

  write(level, message, args) {
    const line = `[${this.namespace}] ${level} ${format(message, ...args)}`;
    this.lines.push(line);
    return line;
  }
}

function createLogger(namespace) {
  return new Logger(namespace);
}

module.exports = { Logger, createLogger };
