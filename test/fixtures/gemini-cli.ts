/**
 * Requests captured from Gemini CLI 0.72.0 (npm @google/gemini-cli@0.72.0) against a scripted local server, with a
 * temporary HOME and fake credentials (documentation/architecture.md, Gemini CLI). System prompt, tool declarations
 * and session context are cut; usernames, paths and timestamps in call ids are sanitized. Everything else, key order
 * included, is as sent.
 */

/** API key (`GOOGLE_GEMINI_BASE_URL`): POST /v1beta/models/gemini-3.1-pro-preview-customtools:streamGenerateContent?alt=sse */
export const GEMINI_API_KEY_PATH = "/v1beta/models/gemini-3.1-pro-preview-customtools:streamGenerateContent?alt=sse";
export const GEMINI_API_KEY_HEADERS = {
  "user-agent": "GeminiCLI-tui/0.72.0/gemini-3.1-pro-preview (darwin; arm64; terminal)",
  "x-goog-api-client": "google-genai-sdk/1.30.0 gl-node/v24.20.0",
  "content-type": "application/json",
  "x-toonarrow-session": "4242"
};
export const GEMINI_API_KEY_BODY = {
  "contents": [
    {
      "parts": [
        {
          "text": "<session_context>\n<omitted from the fixture>\n</session_context>"
        },
        {
          "text": "list files"
        }
      ],
      "role": "user"
    },
    {
      "parts": [
        {
          "functionCall": {
            "id": "run_shell_command_1796297826820_0",
            "args": {
              "command": "ls -la files",
              "description": "list"
            },
            "name": "run_shell_command"
          },
          "thoughtSignature": "skip_thought_signature_validator"
        }
      ],
      "role": "model"
    },
    {
      "parts": [
        {
          "functionResponse": {
            "id": "run_shell_command_1796297826820_0",
            "name": "run_shell_command",
            "response": {
              "output": "<untrusted_context>\nOutput: total 240\ndrwxr-xr-x@ 32 user  wheel  1024 Dec  3 12:37 .\ndrwxr-xr-x@  5 user  wheel   160 Dec  3 12:37 ..\n-rw-r--r--@  1 user  wheel     1 Dec  3 12:37 file-0.ts\n-rw-r--r--@  1 user  wheel     2 Dec  3 12:37 file-1.ts\n-rw-r--r--@  1 user  wheel    11 Dec  3 12:37 file-10.ts\n-rw-r--r--@  1 user  wheel    12 Dec  3 12:37 file-11.ts\n-rw-r--r--@  1 user  wheel    13 Dec  3 12:37 file-12.ts\n-rw-r--r--@  1 user  wheel    14 Dec  3 12:37 file-13.ts\n-rw-r--r--@  1 user  wheel    15 Dec  3 12:37 file-14.ts\n-rw-r--r--@  1 user  wheel    16 Dec  3 12:37 file-15.ts\n-rw-r--r--@  1 user  wheel    17 Dec  3 12:37 file-16.ts\n-rw-r--r--@  1 user  wheel    18 Dec  3 12:37 file-17.ts\n-rw-r--r--@  1 user  wheel    19 Dec  3 12:37 file-18.ts\n-rw-r--r--@  1 user  wheel    20 Dec  3 12:37 file-19.ts\n-rw-r--r--@  1 user  wheel     3 Dec  3 12:37 file-2.ts\n-rw-r--r--@  1 user  wheel    21 Dec  3 12:37 file-20.ts\n-rw-r--r--@  1 user  wheel    22 Dec  3 12:37 file-21.ts\n-rw-r--r--@  1 user  wheel    23 Dec  3 12:37 file-22.ts\n-rw-r--r--@  1 user  wheel    24 Dec  3 12:37 file-23.ts\n-rw-r--r--@  1 user  wheel    25 Dec  3 12:37 file-24.ts\n-rw-r--r--@  1 user  wheel    26 Dec  3 12:37 file-25.ts\n-rw-r--r--@  1 user  wheel    27 Dec  3 12:37 file-26.ts\n-rw-r--r--@  1 user  wheel    28 Dec  3 12:37 file-27.ts\n-rw-r--r--@  1 user  wheel    29 Dec  3 12:37 file-28.ts\n-rw-r--r--@  1 user  wheel    30 Dec  3 12:37 file-29.ts\n-rw-r--r--@  1 user  wheel     4 Dec  3 12:37 file-3.ts\n-rw-r--r--@  1 user  wheel     5 Dec  3 12:37 file-4.ts\n-rw-r--r--@  1 user  wheel     6 Dec  3 12:37 file-5.ts\n-rw-r--r--@  1 user  wheel     7 Dec  3 12:37 file-6.ts\n-rw-r--r--@  1 user  wheel     8 Dec  3 12:37 file-7.ts\n-rw-r--r--@  1 user  wheel     9 Dec  3 12:37 file-8.ts\n-rw-r--r--@  1 user  wheel    10 Dec  3 12:37 file-9.ts\nProcess Group PGID: 54789\n</untrusted_context>"
            }
          }
        }
      ],
      "role": "user"
    },
    {
      "parts": [
        {
          "functionCall": {
            "id": "read_file_1796297826869_0",
            "args": {
              "file_path": "a.txt"
            },
            "name": "read_file"
          },
          "thoughtSignature": "skip_thought_signature_validator"
        },
        {
          "functionCall": {
            "id": "run_shell_command_1796297826870_1",
            "args": {
              "command": "ls -la files | cat"
            },
            "name": "run_shell_command"
          }
        },
        {
          "functionCall": {
            "id": "run_shell_command_1796297826871_2",
            "args": {
              "command": "exit 3"
            },
            "name": "run_shell_command"
          }
        }
      ],
      "role": "model"
    },
    {
      "parts": [
        {
          "functionResponse": {
            "id": "read_file_1796297826869_0",
            "name": "read_file",
            "response": {
              "output": "alpha\nbeta\n"
            }
          }
        },
        {
          "functionResponse": {
            "id": "run_shell_command_1796297826870_1",
            "name": "run_shell_command",
            "response": {
              "output": "<untrusted_context>\nOutput: total 240\ndrwxr-xr-x@ 32 user  wheel  1024 Dec  3 12:37 .\ndrwxr-xr-x@  5 user  wheel   160 Dec  3 12:37 ..\n-rw-r--r--@  1 user  wheel     1 Dec  3 12:37 file-0.ts\n-rw-r--r--@  1 user  wheel     2 Dec  3 12:37 file-1.ts\n-rw-r--r--@  1 user  wheel    11 Dec  3 12:37 file-10.ts\n-rw-r--r--@  1 user  wheel    12 Dec  3 12:37 file-11.ts\n-rw-r--r--@  1 user  wheel    13 Dec  3 12:37 file-12.ts\n-rw-r--r--@  1 user  wheel    14 Dec  3 12:37 file-13.ts\n-rw-r--r--@  1 user  wheel    15 Dec  3 12:37 file-14.ts\n-rw-r--r--@  1 user  wheel    16 Dec  3 12:37 file-15.ts\n-rw-r--r--@  1 user  wheel    17 Dec  3 12:37 file-16.ts\n-rw-r--r--@  1 user  wheel    18 Dec  3 12:37 file-17.ts\n-rw-r--r--@  1 user  wheel    19 Dec  3 12:37 file-18.ts\n-rw-r--r--@  1 user  wheel    20 Dec  3 12:37 file-19.ts\n-rw-r--r--@  1 user  wheel     3 Dec  3 12:37 file-2.ts\n-rw-r--r--@  1 user  wheel    21 Dec  3 12:37 file-20.ts\n-rw-r--r--@  1 user  wheel    22 Dec  3 12:37 file-21.ts\n-rw-r--r--@  1 user  wheel    23 Dec  3 12:37 file-22.ts\n-rw-r--r--@  1 user  wheel    24 Dec  3 12:37 file-23.ts\n-rw-r--r--@  1 user  wheel    25 Dec  3 12:37 file-24.ts\n-rw-r--r--@  1 user  wheel    26 Dec  3 12:37 file-25.ts\n-rw-r--r--@  1 user  wheel    27 Dec  3 12:37 file-26.ts\n-rw-r--r--@  1 user  wheel    28 Dec  3 12:37 file-27.ts\n-rw-r--r--@  1 user  wheel    29 Dec  3 12:37 file-28.ts\n-rw-r--r--@  1 user  wheel    30 Dec  3 12:37 file-29.ts\n-rw-r--r--@  1 user  wheel     4 Dec  3 12:37 file-3.ts\n-rw-r--r--@  1 user  wheel     5 Dec  3 12:37 file-4.ts\n-rw-r--r--@  1 user  wheel     6 Dec  3 12:37 file-5.ts\n-rw-r--r--@  1 user  wheel     7 Dec  3 12:37 file-6.ts\n-rw-r--r--@  1 user  wheel     8 Dec  3 12:37 file-7.ts\n-rw-r--r--@  1 user  wheel     9 Dec  3 12:37 file-8.ts\n-rw-r--r--@  1 user  wheel    10 Dec  3 12:37 file-9.ts\nProcess Group PGID: 54792\n</untrusted_context>"
            }
          }
        },
        {
          "functionResponse": {
            "id": "run_shell_command_1796297826871_2",
            "name": "run_shell_command",
            "response": {
              "output": "<untrusted_context>\nOutput: (empty)\nExit Code: 3\nProcess Group PGID: 54793\n</untrusted_context>"
            }
          }
        }
      ],
      "role": "user"
    }
  ],
  "systemInstruction": {
    "role": "user",
    "parts": [
      {
        "text": "<Gemini CLI system prompt, omitted from the fixture>"
      }
    ]
  },
  "tools": [
    {
      "functionDeclarations": [
        {
          "name": "update_topic"
        },
        {
          "name": "list_directory"
        },
        {
          "name": "read_file"
        },
        {
          "name": "grep_search"
        },
        {
          "name": "glob"
        },
        {
          "name": "replace"
        },
        {
          "name": "write_file"
        },
        {
          "name": "web_fetch"
        },
        {
          "name": "run_shell_command"
        },
        {
          "name": "list_background_processes"
        },
        {
          "name": "read_background_output"
        },
        {
          "name": "google_web_search"
        },
        {
          "name": "enter_plan_mode"
        },
        {
          "name": "invoke_agent"
        },
        {
          "name": "activate_skill"
        }
      ]
    }
  ],
  "generationConfig": {
    "temperature": 1,
    "topP": 0.95,
    "topK": 64,
    "thinkingConfig": {
      "includeThoughts": true,
      "thinkingLevel": "HIGH"
    }
  }
};

/** Google sign-in (Code Assist, `CODE_ASSIST_ENDPOINT`): POST /v1internal:streamGenerateContent?alt=sse */
export const CODE_ASSIST_PATH = "/v1internal:streamGenerateContent?alt=sse";
export const CODE_ASSIST_HEADERS = {
  "content-type": "application/json",
  "user-agent": "GeminiCLI-tui/0.72.0/gemini-2.5-pro (darwin; arm64; terminal) google-api-nodejs-client/10.9.0",
  "x-goog-api-client": "gl-node/24.20.0",
  "x-toonarrow-session": "4242"
};
export const CODE_ASSIST_BODY = {
  "model": "gemini-2.5-pro",
  "project": "fake-project",
  "user_prompt_id": "93f0b1f7-92c1-459c-93c6-896f23ad9dd8",
  "request": {
    "contents": [
      {
        "role": "user",
        "parts": [
          {
            "text": "<session_context>\n<omitted from the fixture>\n</session_context>"
          },
          {
            "text": "list files"
          }
        ]
      },
      {
        "role": "model",
        "parts": [
          {
            "functionCall": {
              "name": "run_shell_command",
              "args": {
                "command": "ls -la files",
                "description": "list"
              },
              "id": "run_shell_command_1796297827786_0"
            },
            "thoughtSignature": "skip_thought_signature_validator"
          }
        ]
      },
      {
        "role": "user",
        "parts": [
          {
            "functionResponse": {
              "id": "run_shell_command_1796297827786_0",
              "name": "run_shell_command",
              "response": {
                "output": "<untrusted_context>\nOutput: total 240\ndrwxr-xr-x@ 32 user  wheel  1024 Dec  3 12:37 .\ndrwxr-xr-x@  5 user  wheel   160 Dec  3 12:37 ..\n-rw-r--r--@  1 user  wheel     1 Dec  3 12:37 file-0.ts\n-rw-r--r--@  1 user  wheel     2 Dec  3 12:37 file-1.ts\n-rw-r--r--@  1 user  wheel    11 Dec  3 12:37 file-10.ts\n-rw-r--r--@  1 user  wheel    12 Dec  3 12:37 file-11.ts\n-rw-r--r--@  1 user  wheel    13 Dec  3 12:37 file-12.ts\n-rw-r--r--@  1 user  wheel    14 Dec  3 12:37 file-13.ts\n-rw-r--r--@  1 user  wheel    15 Dec  3 12:37 file-14.ts\n-rw-r--r--@  1 user  wheel    16 Dec  3 12:37 file-15.ts\n-rw-r--r--@  1 user  wheel    17 Dec  3 12:37 file-16.ts\n-rw-r--r--@  1 user  wheel    18 Dec  3 12:37 file-17.ts\n-rw-r--r--@  1 user  wheel    19 Dec  3 12:37 file-18.ts\n-rw-r--r--@  1 user  wheel    20 Dec  3 12:37 file-19.ts\n-rw-r--r--@  1 user  wheel     3 Dec  3 12:37 file-2.ts\n-rw-r--r--@  1 user  wheel    21 Dec  3 12:37 file-20.ts\n-rw-r--r--@  1 user  wheel    22 Dec  3 12:37 file-21.ts\n-rw-r--r--@  1 user  wheel    23 Dec  3 12:37 file-22.ts\n-rw-r--r--@  1 user  wheel    24 Dec  3 12:37 file-23.ts\n-rw-r--r--@  1 user  wheel    25 Dec  3 12:37 file-24.ts\n-rw-r--r--@  1 user  wheel    26 Dec  3 12:37 file-25.ts\n-rw-r--r--@  1 user  wheel    27 Dec  3 12:37 file-26.ts\n-rw-r--r--@  1 user  wheel    28 Dec  3 12:37 file-27.ts\n-rw-r--r--@  1 user  wheel    29 Dec  3 12:37 file-28.ts\n-rw-r--r--@  1 user  wheel    30 Dec  3 12:37 file-29.ts\n-rw-r--r--@  1 user  wheel     4 Dec  3 12:37 file-3.ts\n-rw-r--r--@  1 user  wheel     5 Dec  3 12:37 file-4.ts\n-rw-r--r--@  1 user  wheel     6 Dec  3 12:37 file-5.ts\n-rw-r--r--@  1 user  wheel     7 Dec  3 12:37 file-6.ts\n-rw-r--r--@  1 user  wheel     8 Dec  3 12:37 file-7.ts\n-rw-r--r--@  1 user  wheel     9 Dec  3 12:37 file-8.ts\n-rw-r--r--@  1 user  wheel    10 Dec  3 12:37 file-9.ts\nProcess Group PGID: 54867\n</untrusted_context>"
              }
            }
          }
        ]
      },
      {
        "role": "model",
        "parts": [
          {
            "functionCall": {
              "name": "read_file",
              "args": {
                "file_path": "a.txt"
              },
              "id": "read_file_1796297827829_0"
            },
            "thoughtSignature": "skip_thought_signature_validator"
          },
          {
            "functionCall": {
              "name": "run_shell_command",
              "args": {
                "command": "ls -la files | cat"
              },
              "id": "run_shell_command_1796297827831_1"
            }
          },
          {
            "functionCall": {
              "name": "run_shell_command",
              "args": {
                "command": "exit 3"
              },
              "id": "run_shell_command_1796297827831_2"
            }
          }
        ]
      },
      {
        "role": "user",
        "parts": [
          {
            "functionResponse": {
              "id": "read_file_1796297827829_0",
              "name": "read_file",
              "response": {
                "output": "alpha\nbeta\n"
              }
            }
          },
          {
            "functionResponse": {
              "id": "run_shell_command_1796297827831_1",
              "name": "run_shell_command",
              "response": {
                "output": "<untrusted_context>\nOutput: total 240\ndrwxr-xr-x@ 32 user  wheel  1024 Dec  3 12:37 .\ndrwxr-xr-x@  5 user  wheel   160 Dec  3 12:37 ..\n-rw-r--r--@  1 user  wheel     1 Dec  3 12:37 file-0.ts\n-rw-r--r--@  1 user  wheel     2 Dec  3 12:37 file-1.ts\n-rw-r--r--@  1 user  wheel    11 Dec  3 12:37 file-10.ts\n-rw-r--r--@  1 user  wheel    12 Dec  3 12:37 file-11.ts\n-rw-r--r--@  1 user  wheel    13 Dec  3 12:37 file-12.ts\n-rw-r--r--@  1 user  wheel    14 Dec  3 12:37 file-13.ts\n-rw-r--r--@  1 user  wheel    15 Dec  3 12:37 file-14.ts\n-rw-r--r--@  1 user  wheel    16 Dec  3 12:37 file-15.ts\n-rw-r--r--@  1 user  wheel    17 Dec  3 12:37 file-16.ts\n-rw-r--r--@  1 user  wheel    18 Dec  3 12:37 file-17.ts\n-rw-r--r--@  1 user  wheel    19 Dec  3 12:37 file-18.ts\n-rw-r--r--@  1 user  wheel    20 Dec  3 12:37 file-19.ts\n-rw-r--r--@  1 user  wheel     3 Dec  3 12:37 file-2.ts\n-rw-r--r--@  1 user  wheel    21 Dec  3 12:37 file-20.ts\n-rw-r--r--@  1 user  wheel    22 Dec  3 12:37 file-21.ts\n-rw-r--r--@  1 user  wheel    23 Dec  3 12:37 file-22.ts\n-rw-r--r--@  1 user  wheel    24 Dec  3 12:37 file-23.ts\n-rw-r--r--@  1 user  wheel    25 Dec  3 12:37 file-24.ts\n-rw-r--r--@  1 user  wheel    26 Dec  3 12:37 file-25.ts\n-rw-r--r--@  1 user  wheel    27 Dec  3 12:37 file-26.ts\n-rw-r--r--@  1 user  wheel    28 Dec  3 12:37 file-27.ts\n-rw-r--r--@  1 user  wheel    29 Dec  3 12:37 file-28.ts\n-rw-r--r--@  1 user  wheel    30 Dec  3 12:37 file-29.ts\n-rw-r--r--@  1 user  wheel     4 Dec  3 12:37 file-3.ts\n-rw-r--r--@  1 user  wheel     5 Dec  3 12:37 file-4.ts\n-rw-r--r--@  1 user  wheel     6 Dec  3 12:37 file-5.ts\n-rw-r--r--@  1 user  wheel     7 Dec  3 12:37 file-6.ts\n-rw-r--r--@  1 user  wheel     8 Dec  3 12:37 file-7.ts\n-rw-r--r--@  1 user  wheel     9 Dec  3 12:37 file-8.ts\n-rw-r--r--@  1 user  wheel    10 Dec  3 12:37 file-9.ts\nProcess Group PGID: 54871\n</untrusted_context>"
              }
            }
          },
          {
            "functionResponse": {
              "id": "run_shell_command_1796297827831_2",
              "name": "run_shell_command",
              "response": {
                "output": "<untrusted_context>\nOutput: (empty)\nExit Code: 3\nProcess Group PGID: 54872\n</untrusted_context>"
              }
            }
          }
        ]
      }
    ],
    "systemInstruction": {
      "role": "user",
      "parts": [
        {
          "text": "<Gemini CLI system prompt, omitted from the fixture>"
        }
      ]
    },
    "tools": [
      {
        "functionDeclarations": [
          {
            "name": "update_topic"
          },
          {
            "name": "list_directory"
          },
          {
            "name": "read_file"
          },
          {
            "name": "grep_search"
          },
          {
            "name": "glob"
          },
          {
            "name": "replace"
          },
          {
            "name": "write_file"
          },
          {
            "name": "web_fetch"
          },
          {
            "name": "run_shell_command"
          },
          {
            "name": "list_background_processes"
          },
          {
            "name": "read_background_output"
          },
          {
            "name": "google_web_search"
          },
          {
            "name": "enter_plan_mode"
          },
          {
            "name": "invoke_agent"
          },
          {
            "name": "activate_skill"
          }
        ]
      }
    ],
    "generationConfig": {
      "temperature": 1,
      "topP": 0.95,
      "topK": 64,
      "thinkingConfig": {
        "includeThoughts": true,
        "thinkingBudget": 8192
      }
    },
    "session_id": "93f0b1f7-92c1-459c-93c6-896f23ad9dd8"
  }
};
