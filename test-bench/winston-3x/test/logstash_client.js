//
// Client for the Logstash test pipeline's tcp output (port 9999), shared by
// the test files. Test files run in parallel, so one connection can receive
// any test's events.
//
const net = require('net');

// Logstash's tcp output writes events back to back without a delimiter, and
// one TCP chunk can hold several events or part of one (the nested error's
// stack makes events large), so split the stream into complete JSON objects.
const extractEvents = (state, chunk) => {
  const events = [];
  for (const char of chunk) {
    if (state.depth === 0 && char !== '{') {
      continue;
    }
    state.current += char;
    if (state.inString) {
      if (state.escaped) {
        state.escaped = false;
      } else if (char === '\\') {
        state.escaped = true;
      } else if (char === '"') {
        state.inString = false;
      }
    } else if (char === '"') {
      state.inString = true;
    } else if (char === '{') {
      state.depth++;
    } else if (char === '}' && --state.depth === 0) {
      events.push(JSON.parse(state.current));
      state.current = '';
    }
  }
  return events;
};

const assertClient = (port, expectedId) => {
  return new Promise((resolve, reject) => {
    const client = new net.Socket();
    const state = {current: '', depth: 0, inString: false, escaped: false};
    const timeout = setTimeout(() => {
      client.destroy();
      reject(new Error('Timeout waiting for message with id: ' + expectedId));
    }, 10000);

    client.connect(port, 'localhost');

    client.on('data', function(data) {
      for (const message of extractEvents(state, data.toString())) {
        // Only resolve if this is the message we're looking for
        if (message.message && message.message.includes(expectedId)) {
          clearTimeout(timeout);
          resolve(message);
          client.destroy();
          return;
        }
      }
    });

    client.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
      client.destroy();
    });
  });
};

// Collect `count` distinct events whose message contains `runId`. `onReady`
// runs once the client is connected, so the test logs only after that.
const collectClient = (port, runId, count, onReady) => {
  return new Promise((resolve, reject) => {
    const client = new net.Socket();
    const state = {current: '', depth: 0, inString: false, escaped: false};
    const seen = new Map();
    const timeout = setTimeout(() => {
      client.destroy();
      reject(new Error(`Timeout: got ${seen.size} of ${count} events for ${runId}`));
    }, 30000);

    client.connect(port, 'localhost', onReady);

    client.on('data', function(data) {
      for (const message of extractEvents(state, data.toString())) {
        if (message.message && message.message.includes(runId)) {
          seen.set(message.message, message);
          if (seen.size === count) {
            clearTimeout(timeout);
            client.destroy();
            resolve([...seen.values()]);
            return;
          }
        }
      }
    });

    client.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
      client.destroy();
    });
  });
};

module.exports = {assertClient, collectClient};
