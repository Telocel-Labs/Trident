// Lighthouse CI settings referenced by .lighthouserc.json (collect.settings.configPath).
// CommonJS (.cjs) because this package is "type": "module".
module.exports = {
  extends: 'lighthouse:recommended',
  settings: {
    onlyCategories: ['performance'],
  },
};
