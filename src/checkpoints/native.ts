import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { type Candidate, ChangeError } from "./preview.js";

/**
 * Windows Transactional NTFS (TxF) is optional. A transaction gives us an all-or-nothing
 * conditional write without dropping the version check to replace a locked file.
 * Directory handles pin the path. User data travels on stdin. Neither paths nor contents
 * are inserted into the executable script.
 */
const windowsHelper = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class FileTransaction {
  [DllImport("KtmW32.dll", SetLastError=true)]
  static extern SafeFileHandle CreateTransaction(IntPtr a, IntPtr b, uint c, uint d, uint e, uint timeout, IntPtr description);
  [DllImport("KtmW32.dll", SetLastError=true)]
  static extern bool CommitTransaction(SafeFileHandle tx);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern SafeFileHandle CreateFileTransacted(string path,uint access,uint share,IntPtr attr,uint disposition,uint flags,IntPtr template,SafeFileHandle tx,IntPtr version,IntPtr ext);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern bool CreateDirectoryTransacted(string template,string path,IntPtr attr,SafeFileHandle tx);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle file,int kind,byte[] data,int size);
  [StructLayout(LayoutKind.Sequential)]
  struct Info {
    public uint attr,createdLo,createdHi,readLo,readHi,writeLo,writeHi,dev,sizeHi,sizeLo,links,idHi,idLo;
  }
  static void Check(bool ok) {
    if(!ok) throw new Exception("FAIL "+Marshal.GetLastWin32Error());
  }
  static void Expect(bool ok) {
    if(!ok) throw new Exception("CONFLICT");
  }
  static string Identity(SafeFileHandle h,bool directory) {
    Info info;
    Check(GetFileInformationByHandle(h,out info));
    Expect((info.attr & 0x400)==0 && ((info.attr & 16)!=0)==directory);
    if(!directory) Expect(info.links==1 && info.sizeHi==0 && info.sizeLo<=1048576 && (info.attr & 1)==0);
    return info.dev+":"+(((ulong)info.idHi<<32)+info.idLo);
  }
  static string ReadPath() { return Encoding.UTF8.GetString(Convert.FromBase64String(Console.ReadLine())); }
  static void Remove(SafeFileHandle file,bool ifEmpty) {
    bool ok=SetFileInformationByHandle(file,4,new byte[]{1},1);
    if(!ok && ifEmpty && Marshal.GetLastWin32Error()==145) return;
    Check(ok);
  }
  public static void Run() {
    try {
      string root=ReadPath(),path=ReadPath();
      string rootId=Console.ReadLine(),parentId=Console.ReadLine();
      string before=Console.ReadLine(),hash=Console.ReadLine(),data=Console.ReadLine();
      int create=Int32.Parse(Console.ReadLine());
      var cleanup=new HashSet<string>(Console.ReadLine().Split(' '));
      var ancestors=new List<string>();
      for(string dir=Path.GetDirectoryName(path);dir!=null;dir=Path.GetDirectoryName(dir)) ancestors.Add(dir);
      ancestors.Reverse();
      int parent=ancestors.Count-1-create;
      Expect(ancestors.IndexOf(root)>=0 && ancestors.IndexOf(root)<=parent);
      var dirs=new List<SafeFileHandle>();
      var ids=new List<string>();
      using(var tx=CreateTransaction(IntPtr.Zero,IntPtr.Zero,0,0,0,30000,IntPtr.Zero)) {
        Check(!tx.IsInvalid);
        string after="-";
        try {
          for(int i=0;i<ancestors.Count;i++) {
            string dir=ancestors[i];
            if(i>parent) Check(CreateDirectoryTransacted(null,dir,IntPtr.Zero,tx));
            bool mayClean=!cleanup.Contains("") && i>ancestors.IndexOf(root);
            var h=CreateFileTransacted(dir,mayClean?0x10080u:0x80u,3,IntPtr.Zero,3,0x02200000,IntPtr.Zero,tx,IntPtr.Zero,IntPtr.Zero);
            Check(!h.IsInvalid);
            dirs.Add(h);
            string id=Identity(h,true);
            ids.Add(id);
            if(dir==root) Expect(id==rootId);
            if(i==parent) Expect(id==parentId);
          }
          uint access=data=="-"?0x80010000u:0xc0000000u;
          using(var file=CreateFileTransacted(path,access,1,IntPtr.Zero,before=="-"?1u:3u,0x00200000,IntPtr.Zero,tx,IntPtr.Zero,IntPtr.Zero)) {
            Check(!file.IsInvalid);
            string id=Identity(file,false);
            using(var stream=new FileStream(file,data=="-"? FileAccess.Read:FileAccess.ReadWrite)) {
              if(before!="-") {
                Expect(id==before);
                using(var sha=SHA256.Create()) {
                  string actual=BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant();
                  Expect(actual==hash);
                }
              }
              if(data=="-") Remove(file,false);
              else {
                after=id;
                var bytes=Convert.FromBase64String(data);
                Expect(bytes.Length<=1048576);
                stream.Position=0;
                stream.Write(bytes,0,bytes.Length);
                stream.SetLength(bytes.Length);
                stream.Flush(true);
              }
            }
          }
          for(int i=dirs.Count-1;i>ancestors.IndexOf(root);i--) {
            if(cleanup.Contains(ids[i])) {
              Remove(dirs[i],true);
              dirs[i].Dispose();
            }
          }
          Console.WriteLine("READY "+after+" "+ids[ids.Count-1]+" "+String.Join(" ",ids.GetRange(parent+1,create)));
          if(Console.ReadLine()!="COMMIT") return;
          Check(CommitTransaction(tx));
          Console.WriteLine("OK");
        } finally { foreach(var d in dirs) d.Dispose(); }
      }
    } catch(Exception e) {
      Console.WriteLine(e.Message=="CONFLICT" || e.Message.StartsWith("FAIL ")?e.Message:"ERROR");
    }
  }
}
"@
[FileTransaction]::Run()
`;

export interface Receipt {
  afterIdentity?: string;
  parentIdentity: string;
  createdDirs: Record<string, string>;
}

function unavailable(): never {
  throw new ChangeError("SANDBOX_UNAVAILABLE", "无法启动 Windows NTFS 受保护文件事务，未改写文件");
}

/** The transaction rolls back on EOF, process exit, cancellation or any callback failure. */
export async function commitVersion(
  root: string,
  candidate: Candidate,
  cleanup: string[],
  ready: (receipt: Receipt) => Promise<void>,
  signal?: AbortSignal,
): Promise<Receipt> {
  signal?.throwIfAborted();
  const system = process.env.SystemRoot;
  if (process.platform !== "win32" || !system) unavailable();
  const executable = join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(
    executable,
    [
      "-NoLogo",
      "-NonInteractive",
      "-NoProfile",
      "-EncodedCommand",
      Buffer.from(windowsHelper, "utf16le").toString("base64"),
    ],
    {
      windowsHide: true,
      cwd: dirname(executable),
      env: {
        SystemRoot: system,
        windir: system,
        TMP: process.env.TMP,
        TEMP: process.env.TEMP,
        USERPROFILE: process.env.USERPROFILE,
      },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const exited = new Promise<void>((resolve) => {
    child.on("error", () => resolve());
    child.on("close", () => resolve());
  });
  child.stdin.on("error", () => {
    /* Missing acknowledgement is handled below. */
  });
  const timeout = setTimeout(() => child.kill(), 45000);
  const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
  const encode = (text: string) => Buffer.from(text).toString("base64");
  const { before, afterContent, missingDirs } = candidate;
  child.stdin.write(
    [
      encode(root),
      encode(join(root, candidate.relativePath)),
      candidate.rootIdentity,
      candidate.parentIdentity,
      candidate.beforeIdentity ?? "-",
      before.exists ? before.digest : "-",
      afterContent === undefined ? "-" : encode(afterContent),
      missingDirs.length,
      cleanup.join(" "),
      "",
    ].join("\n"),
  );
  let sent: Receipt | undefined;
  try {
    for await (const line of lines) {
      if (line.startsWith("READY ") && !sent) {
        const [, id, parentIdentity, ...created] = line.trim().split(" ");
        if (created.length !== missingDirs.length || !parentIdentity || !id) unavailable();
        const receipt = {
          afterIdentity: id === "-" ? undefined : id,
          parentIdentity,
          createdDirs: Object.fromEntries(missingDirs.map((dir, i) => [dir, created[i]])),
        };
        await ready(receipt);
        signal?.throwIfAborted();
        sent = receipt;
        child.stdin.end("COMMIT\n");
      } else if (line === "OK" && sent) return sent;
      else if (line === "CONFLICT" || /^FAIL (2|3|5|32|80|183|6800)$/.test(line)) {
        throw new ChangeError("CONFLICT", `${candidate.relativePath} 已变化或正被使用`);
      } else if (/^FAIL \d+$/.test(line)) {
        throw new ChangeError("SANDBOX_UNAVAILABLE", `NTFS 文件事务失败 (${line.slice(5)})`);
      }
    }
    if (sent) throw new ChangeError("EFFECT_UNKNOWN", "文件事务确认中断，请核对磁盘");
    unavailable();
  } finally {
    lines.close();
    child.stdin.end();
    await exited;
    clearTimeout(timeout);
  }
}
