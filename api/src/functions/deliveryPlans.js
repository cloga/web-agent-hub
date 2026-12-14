'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { validId, newDeliveryPlan, parsePlanBinding, bindDeliveryPlanStep } = require('../lib/deliveryPlans');

const respond = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
const missing = () => respond(404, { code: 'DELIVERY_PLAN_NOT_FOUND', error: 'No accessible goal, step, or work order.' });
const conflict = () => respond(409, { code: 'DELIVERY_PLAN_CONFLICT', error: 'The goal definition, revision, or bound delivery does not match.' });
const planResponse = (status, { definitionKey, nextSweepAt, ...plan }) => respond(status, { plan });

async function handlePlan(request, context) {
  const member = authenticateMemberRequest(request);
  if (!member) return respond(401, { code: 'UNAUTHORIZED', error: 'Unauthorized' });
  const { planId, stepId } = request.params;
  if (!validId(planId) || (stepId !== undefined && !validId(stepId))) return missing();
  const store = getStore();
  try {
    if (request.method === 'GET') {
      const plan = await store.getDeliveryPlan(member.memberId, planId);
      return plan ? planResponse(200, plan) : missing();
    }
    let body;
    try { body = await request.json(); } catch {
      return respond(400, { code: 'INVALID_DELIVERY_PLAN', error: 'Expected a JSON body.' });
    }
    if (stepId) {
      const input = parsePlanBinding(body);
      if (!input) return respond(400, { code: 'INVALID_PLAN_BINDING', error: 'Expected a work-order reference, delivery key, and plan revision.' });
      const result = await bindDeliveryPlanStep(store, member, planId, stepId, input);
      if (result.status === 404) return missing();
      return result.plan ? planResponse(200, result.plan) : conflict();
    }
    const plan = newDeliveryPlan(planId, member.memberId, body);
    if (!plan) return respond(400, { code: 'INVALID_DELIVERY_PLAN', error: 'Expected a title and 1-12 unique steps with acyclic dependencies and UTC check times.' });
    if (await store.createDeliveryPlan(member.memberId, plan)) return planResponse(201, plan);
    const existing = await store.getDeliveryPlan(member.memberId, planId);
    return existing?.definitionKey === plan.definitionKey ? planResponse(200, existing) : conflict();
  } catch (error) {
    context?.error?.('Delivery plan storage unavailable', error.statusCode || error.name);
    return respond(503, { code: 'DELIVERY_PLAN_UNAVAILABLE', error: 'The delivery goal could not be read or saved. Retry later.' });
  }
}

app.http('deliveryPlan', {
  route: 'super-master/delivery-plans/{planId}', methods: ['GET', 'PUT'], authLevel: 'anonymous', handler: handlePlan,
});
app.http('deliveryPlanBinding', {
  route: 'super-master/delivery-plans/{planId}/steps/{stepId}/binding', methods: ['PUT'], authLevel: 'anonymous', handler: handlePlan,
});
