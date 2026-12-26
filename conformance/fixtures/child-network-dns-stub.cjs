// SPDX-License-Identifier: Apache-2.0
const dns = require('node:dns');

function syntheticLookup() {
  throw new Error('SYNTHETIC_LOOKUP');
}

dns.lookup = syntheticLookup;
dns.resolve4 = syntheticLookup;
dns.lookupService = syntheticLookup;
dns.promises.lookup = async () => syntheticLookup();
