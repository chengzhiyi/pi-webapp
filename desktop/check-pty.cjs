// Compatibility shim for pre-0.1.62 desktop updaters, which invoke
// desktop/check-pty.cjs directly inside the newly downloaded package.
const { checkPty, runCheckPtyCli } = require("../shared/native/check-pty.cjs");

module.exports = { checkPty, runCheckPtyCli };
if (require.main === module) runCheckPtyCli();
