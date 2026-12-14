import { settings } from '../organizer/settings.mjs'
import { crossChecks, pullTasks, submitTasks } from '../storage/cross-task.mjs'
import { accessMemory } from './idle.mjs'

function access(env,readOnly,operation) {
  const identity = settings(env)
  return identity.crossTask ? accessMemory(identity,readOnly,operation) : {status:'DISABLED'}
}

export function pullCrossTask(env) {
  return access(env,false,pullTasks)
}

export function submitCrossTask(env,request) {
  return access(env,false,(db,identity,now)=>submitTasks(db,identity,request,now))
}

export function inspectCrossTask(env) {
  return access(env,true,(db,identity,now)=>({status:'OK',findings:crossChecks(db,identity,now)}))
}
