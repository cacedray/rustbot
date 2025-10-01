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