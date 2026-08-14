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
const libPath = path.resolve(__dirname, 'node_modules/@liamcottle/rustplus.js/rustplus.js');
if (!fs.existsSync(libPath)) {
    console.error('Patch failed: rustplus.js does not exist');
    process.exit(1);
}
const target = 'this.websocket = new WebSocket(address);';
const patched = 'this.websocket = new WebSocket(address, this.wsOptions || {});';
let lib = fs.readFileSync(libPath, 'utf-8');
if (lib.includes(patched)) {
    console.log('ws-options patch already applied');
} else if (lib.includes(target)) {
    fs.writeFileSync(libPath, lib.replace(target, patched), 'utf-8');
    console.log('ws-options patch applied successfully');
} else {
    console.error('Patch failed: websocket construction line not found in rustplus.js');
    process.exit(1);
}