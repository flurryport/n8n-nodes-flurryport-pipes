'use strict';

// n8n loads nodes and credentials from the paths in package.json's "n8n" block; this file is
// the package entry for tooling that requires it directly.
module.exports = {
  nodes: [
    require('./dist/nodes/FlurryPortPipes/FlurryPortPipesTrigger.node.js').FlurryPortPipesTrigger,
    require('./dist/nodes/FlurryPortPipes/FlurryPortPipes.node.js').FlurryPortPipes,
  ],
  credentials: [require('./dist/credentials/FlurryPortPipesApi.credentials.js').FlurryPortPipesApi],
};
