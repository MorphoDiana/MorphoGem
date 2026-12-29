// Loaded only in the Codex JS launcher. Leave its executable resolution,
// stdio, environment and signal forwarding intact.
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';

const {spawn}=childProcess;
childProcess.spawn=(file,args,options)=>{
  if (typeof file==='string' && path.basename(file).toLowerCase()==='codex.exe' && Array.isArray(args)) {
    return spawn(file,args,{...options,windowsHide:true});
  }
  return spawn(file,args,options);
};
syncBuiltinESMExports();
