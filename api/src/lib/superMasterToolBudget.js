'use strict';

function isWithinSuperMasterToolBudget(body) {
  // Both adapters add these fields before returning the API response to the model.
  return Buffer.byteLength(JSON.stringify({ ok: true, httpStatus: 200, ...body })) < 16000;
}

module.exports = { isWithinSuperMasterToolBudget };
