# harness — 줄바꿈을 LF 로 고정한다. Windows 의 core.autocrlf=true 가 add 마다
# "LF will be replaced by CRLF" 를 파일 수만큼 찍지 않게, 그리고 문서 예산이 플랫폼에 따라
# 다르게 세지지 않게. 셸 없이 cmd.exe 가 읽는 배치 파일만 CRLF 다.
* text=auto eol=lf
*.bat text eol=crlf
*.cmd text eol=crlf
