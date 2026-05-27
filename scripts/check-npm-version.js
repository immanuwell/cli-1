// This check can be removed once the project upgrades to node 24 or above

const { execSync } = require('child_process');

try {
  const currentNpm = execSync('npm -v').toString().trim();
  const [major, minor] = currentNpm.split('.').map(Number);

  // Checks if npm is older than 11.12
  if (major < 11 || (major === 11 && minor < 12)) {
    console.error('\x1b[31m%s\x1b[0m', '[ERROR] Project requires npm >= 11.12.1'); // for "min-release-age"
    console.error(`[ERROR] Your current version is: ${currentNpm}`);
    console.error('Please upgrade your npm before running install:');
    console.error('\x1b[32m%s\x1b[0m', ' npm install -g npm@latest\n');
    process.exit(1); // Fails the build safely
  }
} catch (err) {
  console.error('Failed to verify npm version.');
  process.exit(1);
}
