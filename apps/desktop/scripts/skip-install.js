// All production dependencies are bundled by tsup into dist-main/main.js.
// Return false to skip electron-builder's npm/bun install step.
module.exports = async function beforeBuild() {
  return false;
};
