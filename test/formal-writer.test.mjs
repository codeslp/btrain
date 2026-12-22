import "./helpers/session-env.mjs"
import { it } from "node:test"
import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {dispatchPromptFor} from "../src/brain_train/local_review.mjs"
import {assess,classifyAll} from "../src/brain_train/formal/discovery.mjs"
import {preflightPlan,summary} from "../src/brain_train/formal/index.mjs"
import {pending,planSummary,writerPlan} from "../src/brain_train/formal/writer.mjs"

const machine={
 schemaVersion:2,actors:["client"],variables:{count:[0,1,2]},initial:{count:0},
 actions:[{id:"write",actor:"client",when:{count:0},set:{count:1}},{id:"retry",actor:"client",when:{count:1},set:{count:1}}],
 rules:[{id:"Once",action:"retry",forbidden:{count:2},fault:{count:2},observation:"private observation"}],
 assumptions:["Atomic"],bounds:"One job",exclusions:["Progress"]
}

it("retains separate replay and approval risks in the same change",()=>{
  const findings=classifyAll("duplicate delivery after stale approval")
  assert.equal(findings.length,2)
  assert.equal(classifyAll("change button styling").length,0)
})

it("gives the active writer an assignment without sending private input to dispatch",()=>{
 const formal=summary({status:"preview",findings:[{kind:"candidate",id:"objective",paths:["private/path"]}]},"a")
 const prompt=dispatchPromptFor("bth",{status:"in-progress",formal})
 assert.match(prompt,/Write the structured rules/)
 assert.match(prompt,/review code/)
 assert.doesNotMatch(prompt,/private|formal pending/)
 assert.match(dispatchPromptFor("bth",{status:"changes-requested",formal}),/Write the structured rules/)
 assert.equal(dispatchPromptFor("bth",{status:"in-progress"}),"bth")
 assert.doesNotMatch(summary({status:"preview",findings:[{kind:"ordinary"}]},"a"),/Write the structured rules/)
 assert.doesNotMatch(dispatchPromptFor("bth",{status:"ready-for-pr",formal}),/Write the structured rules/)
})

it("takes a diff-only finding through a private writer response and redacted peer handoff",async t=>{
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),"auto-formal-"))
 t.after(()=>fs.rm(tmp,{recursive:true,force:true}))
 const root=path.join(tmp,"repo")
 await fs.mkdir(root)
 const git=(...args)=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim()
 const cli=path.resolve("src/brain_train/cli.mjs")
 const run=(args,extra={},input="")=>execFileSync(process.execPath,[cli,...args],{cwd:root,encoding:"utf8",stdio:"pipe",input,env:{...process.env,BTRAIN_AGENT:"writer",BRAIN_TRAIN_HOME:path.join(tmp,"home"),BTRAIN_NO_REVIEW_DISPATCH:"1",...extra}})
 git("init","-q")
 git("config","user.name","Test")
 git("config","user.email","test@example.org")
 await fs.writeFile(path.join(root,"rules.md"),"# Delivery\nA repeated write may never duplicate a job.")
 git("add","rules.md")
 git("commit","-qm","rules")
 const base=git("rev-parse","HEAD")
 run(["init",root,"--tracked","--core-only","--yes","--no-hooks","--agents","writer,claude"])
 run(["formal","init","--mode","advisory","--apply"])
 const claim=run(["handoff","claim","--task","adjust formatting","--files","service.js","--owner","writer","--reviewer","claude"])
 assert.doesNotMatch(claim,/Write the structured rules/)
 await fs.writeFile(path.join(root,"service.js"),"function retryDelivery() {}")
 git("add","service.js")
 git("commit","-qm","implementation")
 const head=git("rev-parse","HEAD")
 const scope={BTRAIN_LANE:"a",BTRAIN_LANE_LOCKED:"1",BTRAIN_REPO:root}
 const review=["review","code","--lane","a","--base",base,"--head",head]
 const guidance=run(review,scope)
 assert.match(guidance,/Write the structured rules/)
 const finding=guidance.match(/risk-[a-f0-9]{12}/)[0]
 const plan=JSON.parse(run([...review,"--format","json"],scope)).formal
 assert.equal(plan.findings[0].id,finding)
 assert.equal(plan.example.schemaVersion,2)
 const args=["formal","author","--lane","a","--base",base,"--head",head,"--contract",finding,"--source","rules.md","--heading","Delivery"]
 const input=JSON.stringify(machine)
 assert.throws(()=>run(args,{...scope,BTRAIN_PEER_REVIEW:"1"},input))
 assert.throws(()=>run(args,{...scope,BTRAIN_AGENT:"claude"},input))
 assert.throws(()=>run(args.map(x=>x===finding?"objective":x),scope,input))
 assert.throws(()=>run(args,scope,"{}"))
 assert.throws(()=>run(args.map(x=>x===head?base:x),scope,input))
 assert.throws(()=>run(args,scope,"a".repeat(65537)))
 const before=git("status","--porcelain")
 const result=JSON.parse(run(args,scope,input))
 assert.ok(["review","candidate"].includes(result.status))
 assert.equal(git("status","--porcelain"),before)
 assert.doesNotMatch(run(review,scope),/Write the structured rules/)
 // A crash between the draft and its decision resumes the same submission only.
 const decisions=path.join(root,".git","btrain-native-formal","decisions")
 const [record]=await fs.readdir(decisions)
 const recorded=await fs.readFile(path.join(decisions,record),"utf8")
 await fs.rm(path.join(decisions,record))
 assert.throws(()=>run(args,scope,JSON.stringify({...machine,bounds:"Two jobs"})),/already staged/)
 assert.equal(JSON.parse(run(args,scope,input)).resumed,true)
 assert.equal(await fs.readFile(path.join(decisions,record),"utf8"),recorded)
 assert.throws(()=>run(args,scope,input),/already staged/)
 run(["handoff","update","--lane","a","--status","needs-review","--no-dispatch","--base",base,"--head",head,"--preflight","Reviewed written contract","--changed","service.js retry","--verification","node --test","--gap","No production access","--why","Delivery once","--review-ask","Check retries"])
 const show=["formal","show","--lane","a"]
 const packet=JSON.parse(run(show))
 assert.equal(packet.findings.find(f=>f.id===finding).proposal.status,result.status)
 const redacted=run(show,{...scope,BTRAIN_PEER_REVIEW:"1"})
 assert.match(redacted,/Writer draft/)
 assert.doesNotMatch(redacted,/private observation|rules\.md|service\.js|Write the structured rules/)
 await fs.appendFile(result.draft+".tla","changed")
 assert.equal(JSON.parse(run(show)).status,"stale")
 // A changed draft cannot be adopted again. An explicit decision replaces it.
 run(["handoff","--lane","a"],{BTRAIN_AGENT:"claude"})
 run(["handoff","request-changes","--lane","a","--actor","claude","--summary","Fix the retry","--reason-code","missing-verification","--next","Fix it"],{BTRAIN_AGENT:"claude"})
 assert.throws(()=>run(args,scope,input),/already staged/)
 run(["formal","decide","--lane","a","--contract",finding,"--head",head,"--action","defer","--reason","Rule unclear","--revisit","Next review"],scope)
 assert.doesNotMatch(run(review,scope),/Write the structured rules/)
 // The fix commit expires the decision, and the owner can author again.
 await fs.writeFile(path.join(root,"service.js"),"function retryDelivery() { return 1 }")
 git("add","service.js")
 git("commit","-qm","fix")
 const fixed=git("rev-parse","HEAD")
 const swap=x=>x===head?fixed:x
 assert.match(run(review.map(swap),scope),/Write the structured rules/)
 assert.match(run(["handoff","--lane","a"]),/Write the structured rules|Before handoff run/)
 assert.ok(["review","candidate"].includes(JSON.parse(run(args.map(swap),scope,input)).status))
 assert.doesNotMatch(run(review.map(swap),scope),/Write the structured rules/)
 // A new claim for the same task and commit cannot inherit the old draft.
 run(["handoff","resolve","--lane","a","--summary","Restart","--actor","writer"])
 run(["handoff","claim","--lane","a","--task","adjust formatting","--files","service.js","--owner","writer","--reviewer","claude"])
 assert.match(run(review.map(swap),scope),/Write the structured rules/)
})

it("ignores risk wording in tests, and asks each question once",async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"auto-formal-noise-"))
 t.after(()=>fs.rm(root,{recursive:true,force:true}))
 const git=(...args)=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim()
 const commit=async files=>{
  for(const file of files){
   await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true})
   await fs.writeFile(path.join(root,file),"function retryDelivery() {}")
  }
  git("add",".")
  git("commit","-qm","change")
  return git("rev-parse","HEAD")
 }
 git("init","-q")
 git("config","user.name","Test")
 git("config","user.email","test@example.org")
 const base=await commit(["seed.txt"])
 const tests=await commit(["test/a.js","src/b.test.mjs","src/__tests__/c.ts","tests/d.py","pkg/e_test.go","test_f.py"])
 assert.deepEqual((await assess(root,{base,head:tests})).findings,[])
 // Similar names are still runtime code.
 const head=await commit(["src/latest.js","src/attest/service.js"])
 const result=await assess(root,{base,head,objective:"retry delivery"})
 assert.deepEqual(result.findings.map(f=>f.paths),[["src/attest/service.js","src/latest.js"],undefined])
 assert.equal(pending(result.findings).length,1)
 const plan=writerPlan(result,"a")
 assert.deepEqual(plan.findings.map(f=>f.files),[["src/attest/service.js","src/latest.js"]])
 assert.equal(plan.findings[0].fileCount,undefined)
 const wide=await commit([1,2,3,4,5,6].map(n=>"src/w"+n+".js"))
 const many=writerPlan(await assess(root,{base:head,head:wide}),"a")
 assert.equal(many.findings.length,1)
 assert.equal(many.findings[0].files.length,5)
 assert.equal(many.findings[0].fileCount,6)
 assert.match(planSummary(many),/6 in total/)
 assert.equal(pending(result.findings.filter(f=>f.id==="objective")).length,1)
})

it("shows the plan to the owner or an undetected agent, never to another agent",async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"auto-formal-actor-"))
 t.after(()=>fs.rm(root,{recursive:true,force:true}))
 const real=await fs.realpath(root)
 const git=(...args)=>execFileSync("git",args,{cwd:real,encoding:"utf8"}).trim()
 git("init","-q")
 git("config","user.name","Test")
 git("config","user.email","test@example.org")
 git("commit","-qm","base","--allow-empty")
 await fs.mkdir(path.join(real,".git","btrain-native-formal"))
 await fs.writeFile(path.join(real,".git","btrain-native-formal","policy.json"),JSON.stringify({schemaVersion:1,mode:"advisory"}))
 const lane={owner:"writer",status:"in-progress",task:"retry delivery"}
 const plan=(actor,status="in-progress")=>preflightPlan(real,{features:{formal:true}},"a",{...lane,status},actor,"HEAD")
 assert.equal((await plan("writer")).identity,undefined)
 assert.match((await plan("")).identity,/BTRAIN_AGENT/)
 assert.equal(await plan("claude"),null)
 assert.ok(await plan("writer","changes-requested"))
 assert.equal(await plan("writer","needs-review"),null)
})
