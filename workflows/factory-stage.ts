const {workflow,agent,title}=T3;
const Result=Schema.Struct({
  verdict: Schema.Literal("ready","question","changes"),
  message: Schema.String,
  evidence: Schema.Array(Schema.String)
});
export default workflow("factory-stage",{
  version:1, concurrency:2,
  payload:Schema.Struct({name:Schema.String,project:Schema.String,brief:Schema.String,
    provider:Schema.String,model:Schema.String,inspection:Schema.optional(Schema.Boolean)})
},Effect.fn(function*(job){
  yield* title(job.name);
  const answer=yield* agent("execute",{project:job.project,title:job.name,
    model:{instanceId:job.provider,model:job.model},runtimeMode:"auto",
    brief:job.brief,returns:Result,timeout:job.inspection?"8 minutes":"40 minutes"});
  return {answer:answer.value,thread:answer.thread};
}));
