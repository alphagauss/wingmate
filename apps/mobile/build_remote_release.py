import os
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter
from zipfile import ZipFile


RELEASE_CERT_SHA256 = "e0106bcd59f21fdc7e6ed89ad56c83eb4f230861fa85fd3fa160e664b3d27197"

SIGN_APK = r"""
$ErrorActionPreference = 'Stop'
$key = Join-Path $env:WINGMATE_SIGNING_DIR 'wingmate-android.p12'
$passwordFile = Join-Path $env:WINGMATE_SIGNING_DIR 'password.dpapi'
$password = ConvertTo-SecureString -String ((Get-Content -LiteralPath $passwordFile -Raw).Trim())
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
try {
    $env:WINGMATE_SIGNING_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    & $env:WINGMATE_APKSIGNER sign --v4-signing-enabled false --ks $key `
        --ks-key-alias wingmate-android --ks-pass env:WINGMATE_SIGNING_PASSWORD `
        --key-pass env:WINGMATE_SIGNING_PASSWORD `
        --out $env:WINGMATE_SIGNED_APK $env:WINGMATE_UNSIGNED_APK
    exit $LASTEXITCODE
} finally {
    Remove-Item Env:WINGMATE_SIGNING_PASSWORD -ErrorAction SilentlyContinue
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    $password.Dispose()
}
"""


def run_with_progress(command, **options):
    start = perf_counter()
    with subprocess.Popen(command, **options) as process:
        while True:
            try:
                exit_code = process.wait(timeout=10)
                break
            except subprocess.TimeoutExpired:
                print(f"  仍在执行，已用 {perf_counter() - start:.0f} 秒", flush=True)
    if exit_code:
        raise subprocess.CalledProcessError(exit_code, command)
    return perf_counter() - start


def verify_apk(apk, build_tools):
    cert = subprocess.check_output(
        [build_tools / "apksigner.bat", "verify", "--print-certs", apk], text=True
    )
    if f"Signer #1 certificate SHA-256 digest: {RELEASE_CERT_SHA256}" not in cert.splitlines():
        raise RuntimeError("APK 的签名证书与 Wingmate 正式证书不一致。")

    subprocess.run([build_tools / "zipalign.exe", "-c", "-P", "16", "4", apk], check=True)
    badging = subprocess.check_output(
        [build_tools / "aapt.exe", "dump", "badging", apk], text=True, errors="replace"
    ).splitlines()
    package = next((line for line in badging if line.startswith("package: ")), "")
    if (
        not package.startswith("package: name='dev.wingmate.mobile' ")
        or "application-debuggable" in badging
    ):
        raise RuntimeError("APK 的包名或调试标记与 Remote Release 不符。")

    with ZipFile(apk) as archive:
        local_content = ("assets/runtime/", "assets/launch/", "lib/")
        if any(name.startswith(local_content) for name in archive.namelist()):
            raise RuntimeError("Remote APK 包含本地运行时或旧版启动页。")
    return package


def main():
    if os.name != "nt":
        raise RuntimeError("此脚本需要 Windows 和保存正式签名配置的用户账户。")
    if not os.environ.get("JAVA_HOME") or not os.environ.get("ANDROID_HOME"):
        raise RuntimeError("请先配置 JAVA_HOME 和 ANDROID_HOME。")

    mobile = Path(__file__).resolve().parent
    android = mobile / "android"
    build_tools = Path(os.environ["ANDROID_HOME"]) / "build-tools" / "36.0.0"
    signing_dir = Path.home() / ".android" / "wingmate-release"
    for directory, filenames in (
        (build_tools, ("apksigner.bat", "zipalign.exe", "aapt.exe")),
        (signing_dir, ("wingmate-android.p12", "password.dpapi")),
    ):
        for filename in filenames:
            if not (directory / filename).is_file():
                raise RuntimeError(f"缺少所需文件 {directory / filename}")

    output = mobile.parents[1] / "outputs" / "android" / "wingmate-android-remote.apk"
    output.parent.mkdir(parents=True, exist_ok=True)
    unsigned = android / "app/build/outputs/apk/remote/release/app-remote-release-unsigned.apk"

    print("[1/3] 构建 Android Remote Release", flush=True)
    build = run_with_progress(
        [android / "gradlew.bat", ":app:assembleRemoteRelease", "--console=plain"],
        cwd=android,
    )
    print(f"  构建完成，用时 {build:.2f} 秒", flush=True)

    with TemporaryDirectory(prefix=".remote-release-", dir=output.parent) as temp:
        signed = Path(temp) / output.name
        sign_env = {
            **os.environ,
            "WINGMATE_SIGNING_DIR": str(signing_dir),
            "WINGMATE_APKSIGNER": str(build_tools / "apksigner.bat"),
            "WINGMATE_UNSIGNED_APK": str(unsigned),
            "WINGMATE_SIGNED_APK": str(signed),
        }
        # Let Windows PowerShell resolve its own modules when launched from PowerShell 7.
        sign_env.pop("PSMODULEPATH", None)
        print("[2/3] 使用 Wingmate 正式密钥签名", flush=True)
        sign = run_with_progress(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", SIGN_APK],
            env=sign_env,
        )
        print(f"  签名完成，用时 {sign:.2f} 秒", flush=True)

        print("[3/3] 校验签名、对齐和 APK 内容", flush=True)
        start = perf_counter()
        package = verify_apk(signed, build_tools)
        signed.replace(output)
        verify = perf_counter() - start
        print(f"  校验通过，用时 {verify:.2f} 秒", flush=True)

    print(f"{package}\nAPK  {output}\n三阶段合计 {build + sign + verify:.2f} 秒", flush=True)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        main()
    except subprocess.CalledProcessError as error:
        print(f"当前阶段失败，子进程退出码 {error.returncode}。", file=sys.stderr)
        sys.exit(error.returncode)
    except (OSError, RuntimeError) as error:
        print(f"构建失败，{error}", file=sys.stderr)
        sys.exit(1)
