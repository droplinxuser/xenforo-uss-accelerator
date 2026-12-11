<?php
// Rewrites a release zip so that the same sources always give the same bytes: entries in byte order of
// their names, every file and directory stamped with one time, Unix modes 0644 / 0755, no extra fields.
// XenForo's release builder adds files with their checkout mtimes in filesystem order, so two builds of
// one commit differed.  The stamp is SOURCE_DATE_EPOCH when set, else 2000-01-01 UTC plus version_id
// seconds (one fixed time per release).
//
// Usage: php normalize-zip.php <zip> <version_id>
declare(strict_types=1);

if ($argc !== 3 || !is_file($argv[1]) || !ctype_digit($argv[2]))
{
	fwrite(STDERR, "usage: php normalize-zip.php <zip> <version_id>\n");
	exit(2);
}

$path = $argv[1];
$epoch = getenv('SOURCE_DATE_EPOCH');
$mtime = ($epoch !== false && ctype_digit($epoch)) ? (int) $epoch : 946684800 + (int) $argv[2];

$in = new ZipArchive();
if ($in->open($path, ZipArchive::RDONLY) !== true)
{
	fwrite(STDERR, "normalize-zip: cannot open $path\n");
	exit(1);
}

$entries = [];
for ($i = 0; $i < $in->numFiles; $i++)
{
	$name = $in->getNameIndex($i);
	$data = str_ends_with($name, '/') ? null : $in->getFromIndex($i);
	if ($data === false)
	{
		fwrite(STDERR, "normalize-zip: cannot read $name\n");
		exit(1);
	}
	$entries[$name] = $data;
}
$in->close();
ksort($entries, SORT_STRING);

$tmp = $path . '.tmp';
@unlink($tmp);
$out = new ZipArchive();
if ($out->open($tmp, ZipArchive::CREATE | ZipArchive::EXCL) !== true)
{
	fwrite(STDERR, "normalize-zip: cannot create $tmp\n");
	exit(1);
}
foreach ($entries as $name => $data)
{
	if ($data === null)
	{
		$out->addEmptyDir(rtrim($name, '/'));
		$mode = 040755;
	}
	else
	{
		$out->addFromString($name, $data);
		$out->setCompressionName($name, ZipArchive::CM_DEFLATE, 9);
		$mode = 0100644;
	}
	$out->setMtimeName($name, $mtime);
	$out->setExternalAttributesName($name, ZipArchive::OPSYS_UNIX, $mode << 16);
}
if (!$out->close())
{
	fwrite(STDERR, "normalize-zip: cannot write $tmp\n");
	exit(1);
}
rename($tmp, $path);
printf("normalize-zip: %d entries, mtime %s\n", count($entries), gmdate('Y-m-d H:i:s', $mtime));
