import { validateWorkflowGraph, type WorkflowGraph, type WorkflowNodeDefinition } from "./software-development";

export const roles = {
  "product-manager": "产品经理", "tech-lead": "技术负责人", "independent-reviewer": "独立审查员",
  "frontend-engineer": "前端工程师", "backend-engineer": "后端工程师", "ui-designer": "UI 设计师",
  "integration-engineer": "集成工程师", "qa-engineer": "测试工程师",
  teacher: "主讲教师", exercise: "习题设计师", editor: "主编", writer: "撰稿人",
  researcher: "研究员", analyst: "分析师",
};
type Role = keyof typeof roles;
export type Scenario = "software" | "education" | "writing" | "research";
export function classify(goal: string): Scenario {
  if (/开发|系统|平台|网站|商城|小程序|软件|应用|app\b|接口|编程/i.test(goal)) return "software";
  if (/学校|学生|小学|老师|课程|教学|教案|习题|年级|备课/.test(goal)) return "education";
  if (/文章|文案|写作|小说|公众号|稿件|脚本/.test(goal)) return "writing";
  return "research";
}
export function buildPlan(goal: string, scenario = classify(goal)): WorkflowGraph {
  const nodes: WorkflowNodeDefinition[] = [];
  function add(key: string, name: string, role: Role | "owner", dependencies = nodes.slice(-1).map(n=>n.key),
    kind: WorkflowNodeDefinition["kind"] = "task", rollbackTargets: string[] = [], parallelGroup?: string) {
    nodes.push({key,name,agentRole:role,dependencies,kind,rollbackTargets,weight:kind==="task"?10:5,
      ...(kind==="review"?{maxReviewRounds:5}:{}), ...(parallelGroup?{parallelGroup}:{})});
  }
  function review(key: string, name: string, source: string) {
    add(key,name,"independent-reviewer",[source],"review",[source]);
  }
  function approve(key: string, name: string, source: string) {
    add(key,name,"owner",undefined,"approval",[source]);
  }
  const names = {software:"软件研发",education:"教学设计",writing:"内容创作",research:"调研分析"};
  let lead: Role = "tech-lead";
  let final = "testing";
  if(scenario==="software") {
    add("prd","编写 PRD 与验收标准","product-manager");
    review("prd_review","独立审查 PRD","prd");
    approve("prd_approval","确认 PRD","prd");
    add("technical_design","制定技术方案、接口契约和测试计划",lead);
    review("design_review","独立审查技术方案","technical_design");
    approve("technical_approval","确认并冻结技术方案","technical_design");
    const branches: [string,string,Role][] = [["frontend","前端","frontend-engineer"],["backend","后端","backend-engineer"],["ui","UI","ui-designer"]];
    const active = branches.filter(([key,label])=>!goal.includes("不需要"+label)&&!goal.includes("无需"+label)&&
      (!/仅后端|只做后端/.test(goal)||key==="backend")&&(!/仅前端|只做前端/.test(goal)||key==="frontend"));
    if(!active.length) throw new Error("请至少保留一个交付分支");
    for(const [key,label,role] of active) add(key,label+(key==="ui"?"设计":"开发"),role,["technical_approval"],"task",[],"implementation");
    for(const [key,label] of active) review(key+"_review",label+"审查",key);
    add("integration","集成产物与检查接口冲突","integration-engineer",active.map(([key])=>key+"_review"),"merge");
    add("testing","联调、回归与测试报告","qa-engineer");
  } else {
    const education = scenario==="education", writing = scenario==="writing";
    lead = education?"teacher":writing?"editor":"analyst";
    add("outline",education?"设计教学目标与课纲":writing?"确定受众与内容大纲":"明确研究问题与方法",lead);
    review("outline_review","独立审查方案","outline");
    approve("outline_approval","确认方案","outline");
    add("draft",education?"编写教案和分层习题":writing?"撰写正文与校对":"整理资料与分析证据",education?"exercise":writing?"writer":"researcher");
    final="draft";
  }
  review("delivery_review","质量验收",final);
  approve("owner_acceptance","用户最终验收",final);
  if(scenario==="software"){
    for(const node of nodes){
      if(node.key==="delivery_review" || node.key==="owner_acceptance")
        node.rollbackTargets.push("technical_design","prd");
    }
  }
  add("delivery","汇总并交付已验收成果",lead,scenario==="software"?["owner_acceptance","integration","technical_design","prd"]:["owner_acceptance","outline"]);
  const graph = {id:"plan-"+scenario+"-v2",name:names[scenario]+" · "+goal.slice(0,48),version:1,nodes};
  validateWorkflowGraph(graph);
  return graph;
}
