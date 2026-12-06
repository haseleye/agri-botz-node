const fs = require('fs');
const path = require('path');

// The real createScheduleMask, cut out of controllers/iotCloud.js so the tests need neither Mongo nor Arduino libraries
const source = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'iotCloud.js'), 'utf8');
const start = source.indexOf('const createScheduleMask');
const end = source.indexOf('module.exports', start);
const createScheduleMask = new Function(`${source.slice(start, end)}; return createScheduleMask;`)();

module.exports = {createScheduleMask};
