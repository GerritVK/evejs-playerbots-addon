Playerbots helpers. Each one finds the newest EveJS folder in C:\EVE
(C:\EVE\evejs-<version>, highest version with a compose.yaml) and acts only
on that one, wherever it is started from.

  RebuildPlayerbots.bat   rebuild the image with the current code and start
                          server, brain and bots
  PlayerbotsLogs.bat      save recent logs to <EveJS>\_local\playerbots-logs.txt

The copies in the newest EveJS folder are the same scripts. Older EveJS
folders have theirs disabled (renamed to *.disabled-old-version), because they
share the Docker image and project with the live server.
