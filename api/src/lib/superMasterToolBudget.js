'use strict';

function isWithinSuperMasterToolBudget(body) {
  // Both adapters add these fields before returning the API response to the model.
  return Buffer.byteLength(JSON.stringify({ ok: true, httpStatus: 200, ...body })) < 16000;
}

function estimatePromptBudget(text) {
  // UTF-8 bytes account for multilingual text; this is a stable proxy, not a model tokenizer.
  return { chars: text.length, estimatedTokens: Math.ceil(Buffer.byteLength(text) / 4) };
}

module.exports = { isWithinSuperMasterToolBudget, estimatePromptBudget };
