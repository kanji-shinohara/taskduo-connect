// Include terminal strings (OSC, DCS, and others), CSI, and embedded controls.
const ANSI_CONTROLS = /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\r\n]*(?:\x07|\x1b\\|\x9c|(?=[\r\n]|$))|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

export function stripVTControlCharacters(text: string): string {
  return text.replace(ANSI_CONTROLS, "");
}
