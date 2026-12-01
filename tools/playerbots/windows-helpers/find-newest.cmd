@echo off
rem Sets EVEJS to the newest EveJS folder in C:\EVE (evejs-<version>, the
rem highest version that has a compose.yaml). Every Playerbots helper uses it,
rem so they only ever act on the newest EveJS, wherever they are started from.
set "EVEJS="
for /f "delims=" %%D in ('dir /b /ad /o-n "C:\EVE\evejs-2*" 2^>nul') do (
  if not defined EVEJS if exist "C:\EVE\%%D\compose.yaml" if exist "C:\EVE\%%D\config\version.json" set "EVEJS=C:\EVE\%%D"
)
if not defined EVEJS (
  echo No EveJS folder found in C:\EVE ^(expected C:\EVE\evejs-^<version^>^).
  exit /b 1
)
exit /b 0
