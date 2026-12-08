#!/usr/bin/env node
// Inlines engine.js, render.js and app.js into a single self-contained dist/index.html. Zero dependencies.
const fs = require('fs'), path = require('path');
const root = __dirname;
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const guard = (name, src) => { if (/<\/script/i.test(src)) throw new Error(name + ' contains </script>, which would break inlining'); return src; };
let html = read('app/index.html');
html = html.replace('/*__ENGINE__*/', () => guard('engine', read('engine/engine.js')))
           .replace('/*__RENDER__*/', () => guard('render', read('app/render.js')))
           .replace('/*__APP__*/', () => guard('app', read('app/app.js')));
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist/index.html'), html);
console.log('dist/index.html', (html.length / 1024).toFixed(0), 'KB');
