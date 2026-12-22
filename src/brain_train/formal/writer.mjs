import {publicFinding} from "./discovery.mjs"
import {valid} from "./storage.mjs"

// A writer sees a fixed example, never private rules from a different lane.
const example = {
  schemaVersion:2,
  actors:["publisher"],
  variables:{count:[0,1,2]},
  initial:{count:0},
  actions:[
    {id:"send",actor:"publisher",when:{count:0},set:{count:1}},
    {id:"retry",actor:"publisher",when:{count:1},set:{count:1}}
  ],
  rules:[{id:"Once",action:"retry",forbidden:{count:2},fault:{count:2},observation:"Retry creates no second delivery"}],
  assumptions:["Atomic delivery"],bounds:"One delivery and its retry",exclusions:["Eventual delivery"]
}

const assignment="Write the structured rules for each new consequential behavior from a committed requirement. Check existing contracts first. Use the current writer, no external service. If intent is missing or conflicting, record the specific question and defer. Never invent policy."
const actionable=f=>["candidate","semantic"].includes(f.kind)&&!f.decision
// A planning hint is answered through the diff finding that raises the same question.
const duplicate=(f,all)=>/^objective/.test(f.id||"")&&all.some(x=>x!==f&&x.id?.startsWith("risk-")&&x.question===f.question)
export const pending=findings=>findings.filter(f=>actionable(f)&&!duplicate(f,findings))
const laneFlag=id=>valid(id)?" --lane "+id:""

export function planningInstruction(findings,id) {
  const review="Before handoff run btrain review code"+laneFlag(id)+" --base <base> --head HEAD --format json and act on formal findings."
  if(pending(findings).length) return assignment+" "+review
  if(findings.some(f=>f.kind==="revalidate")) return "Check mapped rules for changes. "+review
  return review
}

export function writerPlan(assessment,id) {
  const {findings,base,head}=assessment
  if(!findings.length) return null
  const open=pending(findings)
  const items=findings.filter(f=>!actionable(f)||open.includes(f)).map(f=>({
    id:valid(f.id)?f.id:undefined,kind:f.kind,question:publicFinding(f),files:f.paths?.slice(0,5),fileCount:f.paths?.length>5?f.paths.length:undefined,
    next:f.proposal?"inspect":f.decision?"recorded":actionable(f)?"author":f.kind==="revalidate"?"revalidate":"clarify"
  }))
  const plan={base,head,findings:items}
  const first=items.find(item=>item.next==="author")
  if(first&&base&&head){
    plan.example=example
    plan.instructions=assignment+" For each distinct rule, adapt the example and pipe one JSON object on stdin. Replace placeholders with its committed Markdown source and heading. Use the corresponding finding ID. A finding can name several files. Check each one, and give each distinct behavior its own rule in the same machine. Review the model and controls. For duplicates, existing coverage, ordinary tests or unresolved intent, record a reason and revisit condition with btrain formal decide."
    plan.command="btrain formal author"+laneFlag(id)+" --base "+base+" --head "+head+" --contract "+first.id+" --source <file> --heading <heading>"
  }
  return plan
}

export function planSummary(plan) {
  if(!plan) return ""
  return ["Formal advisory",...plan.findings.map(f=>(f.id||"unknown")+" ["+f.next+"] "+f.question+(f.files?.length?" ("+f.files.join(", ")+(f.fileCount?", "+f.fileCount+" in total":"")+")":"")),
    plan.identity,plan.command&&assignment,plan.command&&"Rerun review code with --format json for the schema and command."].filter(Boolean).join(" | ")
}

export async function writerInput(stream) {
  if(stream.isTTY) throw Error("Pipe the writer's schemaVersion 2 JSON to formal author")
  const chunks=[]
  let size=0
  for await (const chunk of stream){
    size+=chunk.length
    if(size>65536) throw Error("Formal author input exceeds 64 KiB")
    chunks.push(chunk)
  }
  let input
  try{input=JSON.parse(Buffer.concat(chunks).toString("utf8"))}
  catch{throw Error("Expected one guarded machine on stdin")}
  if(input?.schemaVersion!==2) throw Error("Expected schemaVersion 2 on stdin")
  return input
}
