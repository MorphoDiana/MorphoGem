import http from 'node:http';

// The caller chooses one daemon for the whole sequence. A missing response
// after a POST cannot tell us whether Studio already accepted the operation.
export function callTripoDaemon(port, token, action, params = {}, timeout = 45 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
      throw Error('Invalid Tripo daemon state');
    }
    const data = Buffer.from(JSON.stringify({action, params}));
    const unknown = cause => reject(Object.assign(Error('OUTCOME_UNKNOWN', {cause}), {code:'OUTCOME_UNKNOWN'}));
    const req = http.request({
      host: '127.0.0.1', port, path: '/rpc', method: 'POST', timeout,
      headers: {'Content-Type':'application/json','Content-Length':data.length,'x-tripo-token':token},
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', unknown);
      res.on('aborted', unknown);
      res.on('end', () => {
        try {
          const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode === 200 && reply?.ok === true && Object.hasOwn(reply,'result')) resolve(reply.result);
          else if (reply?.error) reject(Error(reply.error));
          else unknown();
        } catch (err) { unknown(err); }
      });
    });
    req.on('timeout', () => req.destroy(Error('Tripo RPC timed out')));
    req.on('error', unknown);
    req.end(data);
  });
}
