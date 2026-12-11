'use strict';

const os = require('node:os');
const mongoose = require('mongoose');

const connectionPrototype = mongoose.Connection.prototype;
const originalOpenUri = connectionPrototype.openUri;

connectionPrototype.openUri = function openUriWithRuntimeAdapters(uri, options) {
  const connectionOptions = options ?? {};

  return originalOpenUri.call(this, uri, {
    ...connectionOptions,
    runtimeAdapters: {
      ...connectionOptions.runtimeAdapters,
      os: connectionOptions.runtimeAdapters?.os ?? os,
    },
  });
};
