const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');
const fs = require('fs');
const path = require('path');

/** The fuses of every packed app; check-start.js compares them with the result. */
const fuses = {
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
};

module.exports = async function afterPack(context) {
  const productFilename = context.packager.appInfo.productFilename;
  const executableName = context.packager.executableName || productFilename;
  const appOutDir = context.appOutDir;

  const candidates = [
    path.join(appOutDir, executableName),
    path.join(appOutDir, productFilename),
    path.join(appOutDir, `${productFilename}.exe`),
    path.join(appOutDir, `${executableName}.exe`),
    path.join(appOutDir, `${productFilename}.app`, 'Contents', 'MacOS', executableName),
    path.join(appOutDir, `${productFilename}.app`, 'Contents', 'MacOS', productFilename),
  ];

  const electronBinaryPath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!electronBinaryPath) {
    const available = fs.existsSync(appOutDir) ? fs.readdirSync(appOutDir).join(', ') : 'appOutDir missing';
    throw new Error(`Could not find packaged executable in ${appOutDir}. Available: ${available}`);
  }

  await flipFuses(electronBinaryPath, { version: FuseVersion.V1, ...fuses });
};
module.exports.fuses = fuses;
