import { describe, expect, test } from "@jest/globals";
import { buildPlan } from "./planner";
import { planAgentTeam } from "./team-plan";

const auth = {
  kind: "user" as const,
  subject: "subject-1",
  userId: "user-1",
  organizationId: "org-1",
  organizationRole: "owner" as const,
  displayName: "Owner",
  issuer: "https://issuer.test",
};

describe("Agent team planner", () => {
  test("requires a project requirement", async () => {
    const response = await planAgentTeam(new Request("https://example.test", {
      method: "POST",
      body: JSON.stringify({}),
    }), {}, auth);
    expect(response.status).toBe(400);
  });

  test("returns one unique child Agent per software delivery role", async () => {
    const response = await planAgentTeam(new Request("https://example.test", {
      method: "POST",
      body: JSON.stringify({ requirement: "开发一个支持多 Agent 的系统" }),
    }), {}, auth);
    expect(response.status).toBe(200);
    const body = await response.json() as { agentIds: string[]; summary: { childAgentCount: number } };
    expect(body.summary.childAgentCount).toBe(8);
    expect(body.agentIds).toEqual([]);
  });
});

test("生成三路独立审查和完整验收链",()=>{
  const graph=buildPlan("开发商城");
  expect(graph.nodes).toHaveLength(17);
  expect(graph.nodes.find(n=>n.key==="integration")?.dependencies).toEqual(["frontend_review","backend_review","ui_review"]);
  expect(graph.nodes.filter(n=>n.kind==="review").every(n=>n.maxReviewRounds===5)).toBe(true);
  expect(graph.nodes.at(-1)?.dependencies).toContain("owner_acceptance");
  expect(buildPlan("只做后端接口").nodes.find(n=>n.key==="integration")?.dependencies).toEqual(["backend_review"]);
  expect(buildPlan("小学数学教案").nodes[0].agentRole).toBe("teacher");
  expect(buildPlan("写公众号文章").nodes[0].agentRole).toBe("editor");
});

test("停用模型或更改预算后不允许提交原方案",async()=>{
  const call=(params:Record<string,unknown>,verified="deepseek-v3-general")=>planAgentTeam(new Request("https://example.test",{method:"POST",body:JSON.stringify({requirement:"商城开发",...params})}),{VERIFIED_TEXT_MODELS:verified,DEEPSEEK_API_KEY:"test",AUTO_AGENT_ALLOWED_PROVIDERS:"deepseek"},auth);
  const preview=await (await call({})).json() as {confirmation:string};
  expect((await call({createMissing:true,confirmation:preview.confirmation,costBudgetUsd:12})).status).toBe(409);
  expect((await call({createMissing:true},"")).status).toBe(409);
});

test("预算不足时禁止确认和创建成员",async()=>{
  const call=(extra:Record<string,unknown>)=>planAgentTeam(new Request("https://example.test",{
    method:"POST",body:JSON.stringify({requirement:"商城开发",tokenBudget:100,...extra})
  }),{VERIFIED_TEXT_MODELS:"deepseek-v3-general",DEEPSEEK_API_KEY:"test",AUTO_AGENT_ALLOWED_PROVIDERS:"deepseek"},auth)
  const preview=await (await call({})).json() as {confirmation:string}
  expect((await call({createMissing:true,confirmation:preview.confirmation})).status).toBe(422)
})
