'use strict';

const { app } = require('@azure/functions');
const { handlePremergeHost } = require('../lib/workOrderPremergeControl');

app.http('workOrderPremergeHost', {
  methods: ['POST'], authLevel: 'anonymous', route: 'hosts/work-order-premerge', handler: handlePremergeHost,
});
