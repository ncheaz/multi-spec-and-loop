'use strict';

const { assessFactoryReadiness, probeBinary } = require('../readiness');

function runDoctor(projectRoot, options = {}) {
  return assessFactoryReadiness(projectRoot, options);
}

module.exports = {
  runDoctor,
  probeBinary,
};
