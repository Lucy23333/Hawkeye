import assert from 'node:assert/strict'
import test from 'node:test'
import {browserArgs} from './chrome.mjs'

const profile='C:\\Temp Dir\\hawkeye-chrome-test'
const url='http://127.0.0.1:12345/'
const common=['--headless','--disable-background-networking','--no-first-run',
  '--no-proxy-server','--user-data-dir='+profile,url]

test('Windows Edge skips compatibility relaunch and keeps the isolated profile',()=>{
  for(const exe of ['msedge.exe','C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\MSEdge.EXE',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe']){
    assert.deepEqual(browserArgs(exe,profile,url,'win32'),['--edge-skip-compat-layer-relaunch',...common])
  }
})

test('Chrome, other executables and non-Windows platforms keep the original arguments',()=>{
  for(const [platform,exe] of [
    ['win32','C:\\Chrome\\chrome.exe'],['win32','notmsedge.exe'],['win32','msedge.exe\\wrapper.exe'],
    ['darwin','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    ['darwin','msedge.exe'],['linux','google-chrome'],['linux','/bin/msedge.exe']
  ]){
    assert.deepEqual(browserArgs(exe,profile,url,platform),common)
  }
})
