# Check a Windows build without loading or executing its code. The CLR #US
# heap has variable-length prefixes and is not aligned on UTF-16 boundaries.
function Test-RembobineQuit([string]$AssemblyPath) {
    $stream = [IO.File]::OpenRead($AssemblyPath)
    try {
        $reader = [System.Reflection.PortableExecutable.PEReader]::new($stream)
        try {
            if (!$reader.HasMetadata) { return $false }
            $metadata = [System.Reflection.Metadata.PEReaderExtensions]::GetMetadataReader($reader)
            $command = $false
            foreach ($handle in $metadata.TypeDefinitions) {
                $type = $metadata.GetTypeDefinition($handle)
                if (!$metadata.StringComparer.Equals($type.Name,'WindowsQuitCommand') -or
                    !$metadata.StringComparer.Equals($type.Namespace,'Segra.Backend.Platform.Windows')) { continue }
                foreach ($method in $type.GetMethods()) {
                    if ($metadata.StringComparer.Equals($metadata.GetMethodDefinition($method).Name,'RequestAsync')) {
                        $command = $true
                        break
                    }
                }
                break
            }
            if (!$command) { return $false }
            $literal = [System.Reflection.Metadata.Ecma335.MetadataTokens]::UserStringHandle(0)
            while ($true) {
                $literal = [System.Reflection.Metadata.Ecma335.MetadataReaderExtensions]::GetNextHandle($metadata,$literal)
                if ($literal.IsNil) { return $false }
                if ($metadata.GetUserString($literal) -ceq '--quit') { return $true }
            }
        } finally { $reader.Dispose() }
    } catch [BadImageFormatException] {
        return $false
    } finally { $stream.Dispose() }
}
