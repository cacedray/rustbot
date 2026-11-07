const fs = require('fs');
const path = require('path');

const filePath = path.resolve(__dirname, 'node_modules/@liamcottle/rustplus.js/rustplus.proto');

if (!fs.existsSync(filePath)) {
    console.error('Patch failed: File does not exist');
    process.exit(1);
}

let content = fs.readFileSync(filePath, 'utf-8');
let lines = content.split('\n')

lines[0] = lines[0].replace("2", "3")
lines[230] = lines[230].replace("required", "")
lines[231] = lines[231].replace("required", "")
lines[283] = lines[283].replace("required", "")
lines[293] = lines[293].replace("required", "")
lines[294] = lines[294].replace("required", "")
lines[295] = lines[295].replace("required", "")
lines[296] = lines[296].replace("required", "")
lines[300] = lines[300].replace("required", "")
lines[338] = lines[338].replace("required", "")
lines[339] = lines[339].replace("required", "")
lines[340] = lines[340].replace("required", "")

let newcontent = lines.join('\n')
newcontent = newcontent.replaceAll("required", "")

fs.writeFileSync(filePath, newcontent, 'utf-8');
console.log('Patch applied successfully');

// Second patch, same idea: the library builds its websocket with no options
// (`new WebSocket(address)`), so there is no way to hand it an agent — and the
// egress-pool feature selects the SOURCE IP per bot by dialling through a
// SOCKS proxy agent (rustplus/egressPool.js). One line makes the constructor
// read `this.wsOptions`, which RustPlusBot.initConnection sets when the bot is
// allocated to a proxy endpoint. Idempotent; hard-fails when the construction
// line moved upstream, because silently dialling everything direct would blow
// the 5-sockets-per-IP ceiling the feature exists to raise.
//
// Since the relay migration (docs/rustplus-relay.md) the same line also takes
// `this.wsProtocols` (the relay's ["rustplus.auth.v1", <token>] subprotocols;
// ws treats undefined as none), and the address line prefers
// `this.addressOverride` (wss://companion-rust.facepunch.com/socket/{serverId})
// over the library's own direct/proxy address. Both hard-fail the same way:
// a relay bot that silently dialled the direct address would reach a closed
// port on every updated server.
//
// And the construction is guarded by `if (this.cancelled) return;`: connect()
// builds the socket inside protobuf.load().then(), so RustPlusBot's teardown
// (cleanupRustplusInstance) can land BEFORE there is a socket to close. Without
// the guard the promise then opened an untracked socket on the detached
// instance, e.g. a relay socket while the relay gate was tripped.
const libPath = path.resolve(__dirname, 'node_modules/@liamcottle/rustplus.js/rustplus.js');
if (!fs.existsSync(libPath)) {
    console.error('Patch failed: rustplus.js does not exist');
    process.exit(1);
}
let lib = fs.readFileSync(libPath, 'utf-8');

// Every earlier state this line has been in, newest last. The final form
// CONTAINS ctorV2, so it is checked first.
const ctorOriginal = 'this.websocket = new WebSocket(address);';
const ctorV1 = 'this.websocket = new WebSocket(address, this.wsOptions || {});';
const ctorV2 = 'this.websocket = new WebSocket(address, this.wsProtocols, this.wsOptions || {});';
const ctorPatched = 'if (this.cancelled) return; ' + ctorV2;
if (lib.includes(ctorPatched)) {
    console.log('ws-options/protocols/cancel patch already applied');
} else if (lib.includes(ctorV2)) {
    lib = lib.replace(ctorV2, ctorPatched);
    console.log('ws patch upgraded with the cancel guard');
} else if (lib.includes(ctorV1)) {
    lib = lib.replace(ctorV1, ctorPatched);
    console.log('ws-options patch upgraded to take subprotocols + cancel guard');
} else if (lib.includes(ctorOriginal)) {
    lib = lib.replace(ctorOriginal, ctorPatched);
    console.log('ws-options/protocols/cancel patch applied successfully');
} else {
    console.error('Patch failed: websocket construction line not found in rustplus.js');
    process.exit(1);
}

const addrExpr = 'this.useFacepunchProxy ? `wss://companion-rust.facepunch.com/game/${this.server}/${this.port}` : `ws://${this.server}:${this.port}`';
const addrOriginal = 'var address = ' + addrExpr + ';';
const addrPatched = 'var address = this.addressOverride || (' + addrExpr + ');';
if (lib.includes(addrPatched)) {
    console.log('relay address patch already applied');
} else if (lib.includes(addrOriginal)) {
    lib = lib.replace(addrOriginal, addrPatched);
    console.log('relay address patch applied successfully');
} else {
    console.error('Patch failed: websocket address line not found in rustplus.js');
    process.exit(1);
}

fs.writeFileSync(libPath, lib, 'utf-8');
