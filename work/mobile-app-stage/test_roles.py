import unittest

from roles import ROLE_POLICIES, ROLE_PROMPTS, authorize_tool, validate_role_output


class RolePermissionTests(unittest.TestCase):
    def test_prompts_and_role_json_contracts_are_strict(self):
        examples = {
            "行程管家": {"decision": "delegate_plan", "target_role": "路线规划员", "instruction": "规划", "summary": "摘要"},
            "校园信息员": {"ready": True, "risk_tasks": [], "brief": "事实简报"},
            "路线规划员": {"use_plan_tool": True, "note": "使用沙箱结果", "supplemental_advice": []},
            "行程审核员": {"verdict": "pass", "issues": [], "review_note": "无误"},
        }
        self.assertEqual(set(ROLE_PROMPTS), set(ROLE_POLICIES))
        for role, payload in examples.items():
            self.assertGreater(len(ROLE_PROMPTS[role]), 100)
            self.assertEqual(validate_role_output(role, payload), payload)
            for invalid in ({}, {**payload, "extra": True}):
                with self.subTest(role=role, invalid=invalid), self.assertRaises(ValueError):
                    validate_role_output(role, invalid)
        invalid = dict(examples["行程审核员"], verdict="approved")
        with self.assertRaises(ValueError):
            validate_role_output("行程审核员", invalid)
        invalid = dict(examples["校园信息员"], ready=1)
        with self.assertRaises(ValueError):
            validate_role_output("校园信息员", invalid)

    def test_planner_can_only_call_plan(self):
        authorize_tool("路线规划员", "plan")
        with self.assertRaises(PermissionError):
            authorize_tool("路线规划员", "audit")

    def test_auditor_can_only_call_audit(self):
        authorize_tool("行程审核员", "audit")
        with self.assertRaises(PermissionError):
            authorize_tool("行程审核员", "plan")

    def test_manager_and_information_role_have_no_tool_access(self):
        for role in ("行程管家", "校园信息员"):
            for tool in ("plan", "audit"):
                with self.subTest(role=role, tool=tool):
                    with self.assertRaises(PermissionError):
                        authorize_tool(role, tool)

    def test_unknown_role_and_tool_are_denied(self):
        with self.assertRaises(PermissionError):
            authorize_tool("未知角色", "plan")
        with self.assertRaises(PermissionError):
            authorize_tool("行程规划员", "run_command")

    def test_policy_describes_role_level_and_context_boundary(self):
        self.assertEqual(set(ROLE_POLICIES), {"行程管家", "校园信息员", "路线规划员", "行程审核员"})
        for role, policy in ROLE_POLICIES.items():
            with self.subTest(role=role):
                self.assertTrue(policy["level"])
                self.assertTrue(policy["inputs"])
                self.assertTrue(policy["outputs"])
                self.assertTrue(policy["context_boundary"])
                self.assertIsInstance(policy["tools"], tuple)


if __name__ == "__main__":
    unittest.main()
