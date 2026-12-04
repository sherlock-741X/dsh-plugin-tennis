/* 把 tsc 产出的 lib/client.js 包成宿主客户端模块格式（window.__ModuleLoader__.load）。
 * 幂等：已包过就直接退出，重复构建不会叠加。 */
const fs = require('fs');
const path = require('path');

const clientJsPath = path.join(__dirname, 'lib', 'client.js');
let code = fs.readFileSync(clientJsPath, 'utf8');

if (code.includes('window.__ModuleLoader__.load')) {
  console.log('Already wrapped');
  process.exit(0);
}

const id = require('./package.json').name;
const head = ['window.__ModuleLoader__.load({', `  id: ${JSON.stringify(id)},`, '  factory: (require) => {', '    var module = { exports: {} };', '    var exports = module.exports;', ''].join(String.fromCharCode(10));
const tail = ['', '    return module.exports;', '  }', '});'].join(String.fromCharCode(10));
fs.writeFileSync(clientJsPath, head + String.fromCharCode(10) + code + tail, 'utf8');
console.log('Successfully wrapped lib/client.js');
