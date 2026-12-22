package dev.wingmate.mobile

import dev.wingmate.mobile.theme.ErrorCenter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ErrorCenterTest {
    @Before
    fun setUp() {
        ErrorCenter.resetForTest()
    }

    @Test
    fun redactsCredentialsBeforeTruncation() {
        val redacted =
            ErrorCenter.redactErrorText(
                "Authorization: Bearer secret-jwt\npassword=\"two words\"\nhttps://alice:pass123@host.example/api?token=abc",
            )
        assertFalse(redacted.contains("secret-jwt"))
        assertFalse(redacted.contains("two words"))
        assertFalse(redacted.contains("alice:pass123"))
        assertFalse(redacted.contains("=abc"))
        assertTrue(redacted.contains("Authorization: Bearer [redacted]"))
        assertTrue(redacted.contains("https://[redacted]@host.example/api?token=[redacted]"))
    }

    @Test
    fun parsesStructuredGatewayJsonAndRejectsHtmlPages() {
        val structured =
            """{"error":{"code":"unauthorized","message":"密码错误，请重试","details":null,"fields":[]}}"""
        assertEquals("密码错误，请重试", ErrorCenter.parseGatewayErrorMessage(structured, "登录失败"))

        val legacyJson = """{"error":"旧版错误"}"""
        assertEquals("旧版错误", ErrorCenter.parseGatewayErrorMessage(legacyJson, "登录失败"))

        val plainText = "端口占用\n第二行详情"
        assertEquals("端口占用", ErrorCenter.parseGatewayErrorMessage(plainText, "登录失败"))

        val html = "<!doctype html><html><body>502 Bad Gateway</body></html>"
        assertEquals("登录失败", ErrorCenter.parseGatewayErrorMessage(html, "登录失败"))
    }

    @Test
    fun deduplicatesWithinWindowRemembersIgnoredIdentitiesAndBoundsHistory() {
        val first = ErrorCenter.report("连接失败", source = "局域网", details = "超时", nowMs = 1_000L)
        val second = ErrorCenter.report("连接失败", source = "局域网", details = "超时", nowMs = 5_000L)
        assertEquals(first.id, second.id)
        assertEquals(2, second.count)
        assertEquals(1, ErrorCenter.count())

        assertTrue(ErrorCenter.reportNotice("host:offline", "主机离线", source = "网关", nowMs = 6_000L))
        assertFalse(ErrorCenter.reportNotice("host:offline", "主机离线", source = "网关", nowMs = 7_000L))
        ErrorCenter.clear()
        assertEquals(0, ErrorCenter.count())
        assertFalse(ErrorCenter.reportNotice("host:offline", "主机离线", source = "网关", nowMs = 8_000L))

        for (i in 0 until 65) {
            ErrorCenter.report("错误 $i", source = "测试", nowMs = 20_000L + i)
        }
        assertEquals(50, ErrorCenter.count())
    }
}
